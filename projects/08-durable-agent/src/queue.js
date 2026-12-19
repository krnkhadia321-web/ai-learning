import { Queue } from 'bullmq';

/**
 * THE BELL. It says "look at case 42" and nothing else.
 *
 * The job carries a run id, never the run's state. If state were copied into the job there
 * would be two versions of the truth, and after a crash they would disagree.
 *
 * Creating a run touches two systems: save it in Postgres, then ring the bell in Redis.
 * A crash between the two leaves a saved run nobody was told about, and no transaction can
 * span both. So the bell is allowed to fail, and worker.js regularly checks the cabinet for
 * runs that were forgotten.
 */

export const QUEUE_NAME = 'agent-runs';

const url = new URL(process.env.AGENT_REDIS_URL ?? 'redis://localhost:6380');
export const connection = {
  host: url.hostname,
  port: Number(url.port || 6379),
  maxRetriesPerRequest: null, // BullMQ workers block on Redis, so they need this
};

let queue;
function getQueue() {
  if (!queue) {
    queue = new Queue(QUEUE_NAME, { connection });
    // Without a listener, a Redis outage is an unhandled 'error' event and kills Node.
    let complained = false;
    queue.on('error', (err) => {
      if (!complained) console.error('[queue]', err.code ?? err.message);
      complained = true;
    });
  }
  return queue;
}

const RING_TIMEOUT_MS = 2_000;

/** @returns {Promise<boolean>} false if Redis didn't answer. The run is safe either way. */
export async function ring({ id, wakeups }) {
  const added = getQueue().add(
    'advance',
    { runId: id },
    {
      // Same id, same job: ringing twice for the same piece of work adds it once. A
      // person's answer raises `wakeups`, which makes the follow-up a new job.
      jobId: `${id}-${wakeups}`,
      // 2.5s, 5s, 10s, 20s, 40s: 77 seconds in all. The total is what matters. Groq's limit
      // is per MINUTE, so retries that give up after 30 seconds can fail a healthy run.
      attempts: 7,
      backoff: { type: 'exponential', delay: 2_500 },
      // Finished jobs must go, or their id would block the same run from being re-added.
      // Nothing is lost: the history is in Postgres.
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
  const timeout = new Promise((resolve) => setTimeout(resolve, RING_TIMEOUT_MS, false).unref());
  return Promise.race([added.then(() => true, () => false), timeout]);
}

export const closeQueue = () => queue?.close();
