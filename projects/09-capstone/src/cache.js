import { extractIdentifiers } from '../../04-semantic-cache/src/cache.js';
import { embed, toPgVector } from '../../05-retrieval/src/embeddings.js';
import { createHash } from 'node:crypto';

import { config } from './config.js';
import { SYSTEM_PROMPT } from './prompt.js';
import { pool } from './store.js';

/**
 * THE INDEX-CARD BOX, with its central rule turned around.
 *
 * Project 04: "never cache an answer that used a tool", because tools returned live data. Here
 * the handbook is also reached through a tool, so that rule would cache nothing useful. Worse,
 * the answers it WOULD allow are the ones where the model looked nothing up.
 *
 * What the rule was really after: cache only what stays true for everyone.
 *
 *   ✅ every tool used was the handbook, and the answer passed its checks
 *   ❌ it touched an order, or a customer's message. Otherwise one planted message could
 *      write the answer that everybody else gets
 *
 * Handbook answers are the same for all staff, so there's one shared box instead of one per
 * person. Each card carries the version of everything that produced it: the documents, the
 * prompt and the models. Change any of them and every old card is invisible at once.
 *
 * The first version of this file only used the documents. Then a test ran a bad model, the bad
 * model was replaced, and its wrong answers kept coming: the fix had shipped, but the cache
 * was still serving the bug.
 *
 * It lives in Postgres, not Redis. Project 04's Redis deletes old keys when it's full, and the
 * job queue needs a Redis that never does. One Redis can't be both. Postgres can already
 * compare vectors, so this is one container fewer.
 */

export async function answerVersion() {
  const { rows } = await pool.query(
    `SELECT COALESCE(string_agg(checksum, ',' ORDER BY checksum), '') AS documents FROM documents`);
  return createHash('sha256')
    .update(JSON.stringify([rows[0].documents, SYSTEM_PROMPT, config.model, config.backupModel]))
    .digest('hex').slice(0, 16);
}

export async function findCached(question) {
  // `<=>` is cosine distance, so similarity is 1 minus it. No index: a few hundred rows are
  // compared faster than an index could be consulted.
  const { rows } = await pool.query(
    `SELECT question, answer, sources, 1 - (embedding <=> $1::vector) AS similarity
     FROM answer_cache
     WHERE version = $2 AND identifiers = $3 AND created_at > now() - make_interval(secs => $4)
     ORDER BY embedding <=> $1::vector LIMIT 1`,
    [toPgVector(await embed(question)), await answerVersion(), extractIdentifiers(question), config.cacheTtlSeconds],
  );
  return rows[0]?.similarity >= config.cacheThreshold ? rows[0] : null;
}

/** @param {string} version from when the passages were read, not from now */
export async function storeAnswer({ question, answer, sources, version }) {
  await pool.query('DELETE FROM answer_cache WHERE created_at < now() - make_interval(secs => $1)', [config.cacheTtlSeconds]);
  await pool.query(
    `INSERT INTO answer_cache (question, identifiers, embedding, version, answer, sources)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [question, extractIdentifiers(question), toPgVector(await embed(question)), version, answer, JSON.stringify(sources)],
  );
}
