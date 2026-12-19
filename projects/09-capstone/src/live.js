import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

import { config } from './config.js';

/**
 * EVERYTHING THAT GOES THROUGH REDIS, and all of it may be lost without harm.
 *
 *   ring       "look at case 42" (project 08)
 *   announce   "case 42 changed", "here's the draft so far", "stop working on case 42"
 *
 * The worker writes the answer and the server holds the browser's connection, and they are
 * different processes. `announce` is how words get from one to the other. Redis forgets them
 * at once, which is fine: whatever matters is in Postgres, and the page also checks there.
 */

export const QUEUE_NAME = 'capstone-runs';

const url = new URL(config.redisUrl);
export const connection = {
  host: url.hostname,
  port: Number(url.port || 6379),
  ...(url.password && { password: decodeURIComponent(url.password) }),
  maxRetriesPerRequest: null,
};

/** One line when Redis goes away, rather than one per retry. Without any listener Node dies. */
export function quietly(emitter, name) {
  let complained = false;
  emitter.on('error', (err) => {
    if (!complained) console.error(`[${name}] redis unreachable: ${err.code ?? err.message}`);
    complained = true;
  });
  emitter.on('ready', () => { complained = false; });
  return emitter;
}

let queue;
let publisher;
let subscriber;

/** @returns {Promise<boolean>} false if Redis didn't answer. The run is safe either way. */
export async function ring({ id, wakeups }) {
  queue ??= quietly(new Queue(QUEUE_NAME, { connection }), 'queue');
  const added = queue.add('advance', { runId: id }, {
    jobId: `${id}-${wakeups}`, // ringing twice for the same piece of work adds it once
    attempts: 7, // 77 seconds of retries in all: longer than a per-minute rate limit
    backoff: { type: 'exponential', delay: 2_500 },
    removeOnComplete: true,
    removeOnFail: true,
  });
  const timeout = new Promise((resolve) => setTimeout(resolve, 2_000, false).unref());
  return Promise.race([added.then(() => true, () => false), timeout]);
}

/** @param {{type: 'draft'|'changed'|'cancel', runId: string, text?: string}} message */
export function announce(message) {
  return publisher.publish('live', JSON.stringify(message)).catch(() => {});
}

/** Call once, at startup. Connecting on first use would lose the first few messages. */
export function listen(handler) {
  // No offline queue: a draft that arrives after Redis comes back is worse than none.
  publisher = quietly(new Redis({ ...connection, enableOfflineQueue: false }), 'publish');
  subscriber = quietly(new Redis(connection), 'subscribe');
  subscriber.on('message', (_channel, body) => handler(JSON.parse(body)));
  subscriber.subscribe('live').catch(() => {}); // ioredis subscribes again after a reconnect
}

export const isConnected = () => subscriber?.status === 'ready';

export async function closeLive() {
  publisher?.disconnect();
  subscriber?.disconnect();
  await queue?.close().catch(() => {});
}
