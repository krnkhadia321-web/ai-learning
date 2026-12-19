import './config.js'; // first, see that file
import { Worker } from 'bullmq';

import { warmUp } from '../../05-retrieval/src/embeddings.js';
import { startTracing, flushTraces, inSavedTrace } from './tracing.js';
import { advance } from './agent.js';
import { QUEUE_NAME, connection, quietly, ring, listen, announce, closeLive } from './live.js';
import { loadRun, neglectedRuns, noteError, failRun, logEvent, pool, LostRaceError } from './store.js';

/**
 * THE OPERATOR (project 08). Holds no state, so it can die at any moment. Run as many as you
 * like: `docker compose up --scale worker=3`.
 */

startTracing('capstone-worker');
await warmUp(); // load the embedding model now, rather than during somebody's first question

const inProgress = new Map(); // runId → AbortController

async function work(job) {
  const { runId } = job.data;
  const controller = new AbortController();
  inProgress.set(runId, controller);
  try {
    const run = await loadRun(runId);
    if (!run) return;
    await inSavedTrace(run.traceparent, 'work on run', () => advance(runId, controller.signal));
  } catch (err) {
    if (controller.signal.aborted) return void (await logEvent(runId, 'cancelled: hung up on the model'));
    if (err instanceof LostRaceError) return void (await logEvent(runId, 'cancelled, or another worker got there first. Result thrown away'));

    // The provider's own words can include account details. They go to the log only.
    const shown = err.status ? `The model API returned ${err.status}` : err.message;
    if (err.status) console.error(`[worker] ${err.message}`);
    // A bad key fails the same way every time.
    if ([401, 403, 404].includes(err.status)) {
      await failRun(runId, shown);
      await logEvent(runId, `failed: ${shown}`);
      return;
    }
    await noteError(runId, shown).catch(() => {});
    await logEvent(runId, `will retry: ${shown}`);
    throw err; // BullMQ tries again after a pause, from the last saved step
  } finally {
    inProgress.delete(runId);
    await announce({ type: 'changed', runId });
  }
}

const worker = quietly(
  new Worker(QUEUE_NAME, work, {
    connection, concurrency: 3, lockDuration: 10_000, stalledInterval: 5_000, maxStalledCount: 10,
  }),
  'worker',
);

listen(({ type, runId }) => {
  if (type === 'cancel') inProgress.get(runId)?.abort(new Error('cancelled'));
});

// Check the cabinet, not just the bell (project 08).
const sweeper = setInterval(async () => {
  try {
    for (const run of await neglectedRuns(15)) await ring(run);
  } catch (err) {
    console.error(`[worker] sweep failed: ${err.message}`);
  }
}, 5_000);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(sweeper);
  // Finish what's in hand, but not forever. Anything cut off here is picked up by another
  // worker, so running out of patience is safe.
  setTimeout(() => process.exit(1), 12_000).unref();
  await worker.close();
  await Promise.allSettled([flushTraces(), closeLive(), pool.end()]);
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

console.log('▸ worker ready');
