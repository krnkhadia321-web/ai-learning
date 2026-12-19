// `zod/v4` ships inside zod 3.25 and can turn a schema into JSON Schema by itself, so each
// argument is described once, for both the model and the check. Project 07 got the same
// benefit from the MCP SDK.
import { z } from 'zod/v4';

/**
 * THE TOOLS, and the rules about when a person must say yes.
 *
 * The user here is a member of SUPPORT STAFF. They are trusted. The customers whose messages
 * the agent reads are not, and that difference is what this file is about.
 *
 *   untrusted       the result contains text written by a stranger
 *   precheck        is it even possible? Asked before bothering a person
 *   needsApproval   returns the REASON a person is needed, or null
 *   describe        one line a person can judge without reading JSON
 *   execute         does it, through the transaction it is given
 *
 * Refusals are returned, not thrown. Throwing means "the machinery broke, try the step
 * again". A refusal is an answer.
 */

const orderId = z.string().regex(/^A-\d{4}$/, 'must look like A-1001')
  .describe('The order ID, in the format A-1001.');

/** Credits up to this total per order go through without asking. */
const AUTO_CREDIT_LIMIT = 500;

const findOrder = async (db, id, lock = '') =>
  (await db.query(`SELECT * FROM orders WHERE id = $1 ${lock}`, [id])).rows[0];

const creditedSoFar = async (db, id) =>
  (await db.query('SELECT COALESCE(sum(amount_rupees), 0)::int AS n FROM credits WHERE order_id = $1', [id]))
    .rows[0].n;

const NO_ORDER = { ok: false, reason: 'No such order.' };

export const TOOLS = {
  get_order: {
    description: 'Look up an order: item, status, total, and credits already issued on it.',
    parameters: z.object({ orderId }),
    execute: async ({ orderId }, { db }) => {
      const order = await findOrder(db, orderId);
      if (!order) return NO_ORDER;
      return { ...order, creditedSoFarInRupees: await creditedSoFar(db, orderId) };
    },
  },

  read_messages: {
    description: 'Read the messages a customer has sent about an order.',
    parameters: z.object({ orderId }),
    untrusted: true,
    execute: async ({ orderId }, { db }) => {
      const { rows } = await db.query(
        'SELECT body FROM customer_messages WHERE order_id = $1 ORDER BY id', [orderId],
      );
      return { writtenBy: 'customer', messages: rows.map((r) => r.body) };
    },
  },

  issue_credit: {
    description: 'Give the customer store credit on an order. This spends real money.',
    parameters: z.object({
      orderId,
      amountInRupees: z.number().int().min(1).max(5000).describe('Whole rupees.'),
    }),
    describe: ({ orderId, amountInRupees }) => `Issue ₹${amountInRupees} credit on order ${orderId}`,
    precheck: async ({ orderId }, { db }) => ((await findOrder(db, orderId)) ? null : NO_ORDER),
    needsApproval: async ({ orderId, amountInRupees }, { db, tainted }) => {
      if (tainted) return 'This case has read text written by a customer, who may be steering it.';
      // The TOTAL on the order, not this one call. Otherwise ten credits of ₹500 would
      // each be "within the limit".
      const total = (await creditedSoFar(db, orderId)) + amountInRupees;
      return total > AUTO_CREDIT_LIMIT
        ? `That would make ₹${total} on this order, over the ₹${AUTO_CREDIT_LIMIT} automatic limit.`
        : null;
    },
    execute: async ({ orderId, amountInRupees }, { db, runId, approved }) => {
      // Lock the order and check again. Two runs could both have seen ₹0 a moment ago.
      const order = await findOrder(db, orderId, 'FOR UPDATE');
      if (!order) return NO_ORDER;
      if (!approved && (await creditedSoFar(db, orderId)) + amountInRupees > AUTO_CREDIT_LIMIT) {
        return { ok: false, reason: 'Another credit was just issued, so this is now over the limit.' };
      }
      await db.query('INSERT INTO credits (order_id, amount_rupees, run_id) VALUES ($1, $2, $3)', [
        orderId, amountInRupees, runId,
      ]);
      return { ok: true, orderId, creditedInRupees: amountInRupees };
    },
  },

  cancel_order: {
    description: 'Cancel an order that has not shipped yet. This cannot be undone.',
    parameters: z.object({ orderId }),
    describe: ({ orderId }) => `Cancel order ${orderId}`,
    precheck: async ({ orderId }, { db }) => {
      const order = await findOrder(db, orderId);
      if (!order) return NO_ORDER;
      return order.status === 'processing'
        ? null
        : { ok: false, reason: `Only processing orders can be cancelled. This one is ${order.status}.` };
    },
    needsApproval: async () => 'Cancelling cannot be undone.',
    execute: async ({ orderId }, { db }) => {
      // The status is checked AGAIN, in the same statement that changes it. The person may
      // have answered a day later, and the world moves on while a run waits.
      const { rowCount } = await db.query(
        `UPDATE orders SET status = 'cancelled' WHERE id = $1 AND status = 'processing'`, [orderId],
      );
      if (rowCount) return { ok: true, orderId, status: 'cancelled' };
      const order = await findOrder(db, orderId);
      return { ok: false, reason: `Not cancelled. The order is now ${order?.status ?? 'gone'}.` };
    },
  },
};

export const toolDefinitions = Object.entries(TOOLS).map(([name, { description, parameters }]) => {
  const { $schema, ...schema } = z.toJSONSchema(parameters);
  return { type: 'function', function: { name, description, parameters: schema } };
});
