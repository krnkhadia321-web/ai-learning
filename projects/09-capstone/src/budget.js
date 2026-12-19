import { randomUUID } from 'node:crypto';

import { computeCost } from '../../03-observability/src/genai.js';
import { pool, tx } from './store.js';

/**
 * THE PREPAID CARD, without the overshoot.
 *
 * Project 04 checked the balance before a call and added the price after it. Its notes say why
 * that leaks: ten calls started together all see the same balance, and all go ahead. It also
 * lost the price of any call whose process died before the second half.
 *
 * Here it works like a hotel putting a hold on your card:
 *
 *   reserve   before the call, write down the MOST it could cost. Refuse if that won't fit
 *   settle    after it, replace the hold with the real price, in the same transaction as the step
 *   release   the provider turned the call away (a 429, say), so nothing was billed
 *
 * If a worker dies in the middle, the hold stays, and after two minutes it counts as spent. The
 * provider may well have billed that call, and nobody is left who knows. Counting too much is
 * the safe mistake for a limit.
 */

/** The money is gone. Trying again today won't help. */
export class OverBudgetError extends Error {}

// Roughly 4 characters per token in English. Guess 3, to be too high rather than too low.
const estimateTokens = (value) => Math.ceil(JSON.stringify(value).length / 3);

export function reserve({ run, model, request, maxOutputTokens }) {
  const worstCase = computeCost(model, estimateTokens(request), maxOutputTokens).usd;
  return tx(async (db) => {
    // Locking the user's row makes simultaneous calls take turns. The second one then sees the
    // first one's hold.
    const { rows: [user] } = await db.query(
      'SELECT daily_limit_usd::float AS limit FROM users WHERE id = $1 FOR NO KEY UPDATE', [run.user_id]);
    const { spent, held } = await spentToday(run.user_id, db);
    if (spent + worstCase > user.limit) {
      throw new OverBudgetError(`Daily limit reached for ${run.user_id}: $${spent.toFixed(4)} of $${user.limit} used.`);
    }
    // Most of a hold is never spent, so it's only in the way for a few seconds. This is an
    // ordinary error, and the queue tries again. The first version failed the case instead: of
    // 20 opened together, 17 were refused with half the money still there.
    if (spent + held + worstCase > user.limit) {
      throw new Error('Waiting for your other cases: together they could pass the daily limit');
    }
    const id = randomUUID();
    await db.query(
      'INSERT INTO model_calls (id, run_id, user_id, reserved_usd, model) VALUES ($1, $2, $3, $4, $5)',
      [id, run.id, run.user_id, worstCase, model],
    );
    return id;
  });
}

export const settle = (db, callId, { model, inputTokens, outputTokens, usd }) =>
  db.query(
    `UPDATE model_calls SET actual_usd = $2, model = $3, input_tokens = $4, output_tokens = $5 WHERE id = $1`,
    [callId, usd, model, inputTokens, outputTokens],
  );

export const release = (callId) => pool.query('DELETE FROM model_calls WHERE id = $1', [callId]);

/** @returns {Promise<{spent: number, held: number, limit: number}>} since midnight UTC */
export async function spentToday(userId, db = pool) {
  const { rows } = await db.query(
    `SELECT COALESCE(sum(COALESCE(actual_usd, reserved_usd)) FILTER (WHERE NOT holding), 0)::float AS spent,
            COALESCE(sum(reserved_usd) FILTER (WHERE holding), 0)::float AS held,
            (SELECT daily_limit_usd::float FROM users WHERE id = $1) AS limit
     FROM (SELECT *, actual_usd IS NULL AND at > now() - interval '2 minutes' AS holding FROM model_calls
           WHERE user_id = $1 AND at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') calls`,
    [userId],
  );
  return rows[0];
}
