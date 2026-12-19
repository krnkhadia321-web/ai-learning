import { Worker } from 'bullmq';

import { advance } from './agent.js';
import { QUEUE_NAME, connection, ring, closeQueue } from './queue.js';
import { initSchema, neglectedRuns, noteError, failRun, logEvent, pool, LostRaceError } from './store.js';

/**
 * THE OPERATOR. Holds no state, so it can die at any moment and be replaced by any other.
 *
 * Run as many as you like: `npm run worker` in two terminals gives you two.
 */

await initSchema();

const worker = new Worker(
  QUEUE_NAME,
  async (job) => {
    const { runId } = job.data;
    try {
      await advance(runId);
    } catch (err) {
      // Another worker is further along. Nothing is wrong, and there's nothing to do.
      if (err instanceof LostRaceError) {
        await logEvent(runId, 'another worker got there first, stopping');
        return;
      }
      // The provider's error text can include account details. It goes to the log, and the
      // page gets the short version.
      const shown = err.status ? `The model API returned ${err.status}` : err.message;
      if (err.status) console.error(`[${process.pid}] ${err.message}`);

      // A bad key or an unknown model fails the same way every time. Not 400, though: Groq
      // also uses that for a tool call the model garbled, and the next try often works.
      if ([401, 403, 404].includes(err.status)) {
        await failRun(runId, shown);
        await logEvent(runId, `failed: ${shown}`);
        return;
      }
      // Anything else may pass: rate limits, timeouts, a database restart. Rethrow, and
      // BullMQ tries again after a pause. "Again" means from the last saved step.
      await noteError(runId, shown).catch(() => {});
      await logEvent(runId, `will retry: ${shown}`);
      throw err;
    }
  },
  {
    connection,
    concurrency: 3,
    // HOW A DEAD WORKER IS NOTICED. While working, a worker keeps renewing a lock on its
    // job. If it dies, the renewals stop, the lock runs out, and another worker's regular
    // check hands the job out again. Shorter means faster recovery, but more risk of
    // writing off a worker that was only slow. The default is 30s; 10s makes demos bearable.
    lockDuration: 10_000,
    stalledInterval: 5_000,
    // How often a job may be rescued. agent.js has its own limit in Postgres, so this only
    // needs to be high enough not to get in the way.
    maxStalledCount: 10,
  },
);

let redisDown = false;
worker.on('error', (err) => {
  if (!redisDown) console.error(`[${process.pid}] queue unreachable: ${err.code ?? err.message}`);
  redisDown = true;
});
worker.on('ready', () => { redisDown = false; });

/**
 * CHECK THE CABINET, NOT JUST THE BELL.
 *
 * Catches every way a notification can go missing: the server died before ringing, Redis was
 * restarted and forgot everything, a job ran out of retries. Ringing for a run that already
 * has a job does nothing, so being too eager is harmless.
 */
const SWEEP_EVERY_MS = 5_000;
const NEGLECTED_AFTER_S = 15;
const sweeper = setInterval(async () => {
  try {
    for (const run of await neglectedRuns(NEGLECTED_AFTER_S)) await ring(run);
  } catch (err) {
    console.error(`[${process.pid}] sweep failed: ${err.message}`);
  }
}, SWEEP_EVERY_MS);

// A polite stop: finish the current job, take no more. A crash skips all this, and that has
// to be fine too.
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(sweeper);
  setTimeout(() => process.exit(1), 8_000).unref();
  await worker.close();
  await closeQueue();
  await pool.end();
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('disconnect', stop); // the server that started us has gone

console.log(`▸ worker ${process.pid} ready`);
