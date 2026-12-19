import './stdout-guard.js'; // must stay first, see the file

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { TOOLS } from '../../02-tool-calling/src/tools.js';

/**
 * THE MCP SERVER: the clerk who guards the cabinet.
 *
 * Projects 02 and 05 already have the functions. This file adds no business logic. It
 * puts a standard front desk on them, so any MCP host can use them.
 *
 * What changes is WHO IS CALLING. In project 02 you wrote both the tools and the agent
 * that used them, so a check could live in either. Here the caller is a program you
 * have never seen. Any check that isn't in this process may not happen at all.
 */

// ── Who is calling? ──────────────────────────────────────────────────────────────
//
// Set by whoever launches this process, and deliberately NOT a tool argument. Every
// argument is filled in by a model, so a `userId` argument would mean the model picks
// whose orders it reads.
//
// Be clear about the limit: this is CONFIGURATION, not authentication. Anyone who can
// start this process can set it to anything. That's acceptable over stdio, where the
// launcher is already running code on this machine. A server reachable over a network
// must take identity from a verified token instead.
const userId = process.env.MCP_USER_ID;
if (!userId) {
  // Fail closed. A default user would mean a forgotten setting silently serves
  // somebody else's orders.
  console.error('MCP_USER_ID is not set, so there is no user to act for. Refusing to start.');
  process.exit(1);
}
const ctx = { userId };

const server = new McpServer({ name: 'shop-and-docs', version: '1.0.0' });

// ── Result helpers ───────────────────────────────────────────────────────────────
//
// `isError: true` means "the tool ran into a problem", and the MODEL gets to read it
// and react. That differs from a protocol error, which means the request itself was
// wrong. Same principle as project 02: an error is information the model can act on.
const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

/**
 * Project 02 describes each argument twice: in JSON Schema for the model to read, and
 * in Zod for us to enforce. Its own comments warn that the two can drift apart.
 *
 * MCP closes that gap. The SDK generates the published schema FROM the Zod one, so what
 * is advertised is what is checked. Only the human-readable descriptions are missing
 * from Zod, so copy those across.
 */
function inputSchemaFor({ definition, parameters }) {
  const docs = definition.function.parameters.properties;
  return Object.fromEntries(
    Object.entries(parameters.shape).map(([name, schema]) => [
      name,
      docs[name]?.description ? schema.describe(docs[name].description) : schema,
    ]),
  );
}

// ── Read-only tools from project 02 ──────────────────────────────────────────────
for (const name of ['get_current_time', 'get_order_status', 'search_products']) {
  const tool = TOOLS[name];
  server.registerTool(
    name,
    {
      description: tool.definition.function.description,
      inputSchema: inputSchemaFor(tool),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    // The SDK has already validated `args` against the Zod schema by this point.
    async (args) => ok(await tool.execute(args, ctx)),
  );
}

// ── The destructive tool ─────────────────────────────────────────────────────────
const APPROVAL_TIMEOUT_MS = 5 * 60_000; // a human is reading; the SDK default is 60s

server.registerTool(
  'cancel_order',
  {
    description: TOOLS.cancel_order.definition.function.description,
    inputSchema: inputSchemaFor(TOOLS.cancel_order),
    // The name says it: HINT. A well-behaved host uses this to warn its user. Nothing
    // makes a host read it, so it cannot be the control.
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  async ({ orderId }) => {
    // Look it up BEFORE asking. Otherwise the approval prompt itself would confirm
    // that another user's order exists.
    const order = await TOOLS.get_order_status.execute({ orderId }, ctx);
    if (!order.found) return ok({ ok: false, reason: order.reason });

    // ELICITATION: the server phones back and asks the host to ask its human. A client
    // declares support for it in the handshake. If it can't ask, we don't act.
    if (!server.server.getClientCapabilities()?.elicitation) {
      return fail(
        'Not cancelled. Cancelling needs approval from a person, and this client ' +
          'cannot ask one. Do not retry.',
      );
    }

    const reply = await server.server.elicitInput(
      {
        message: `Cancel order ${orderId} (${order.item}, ${order.total}, currently ${order.status})? This cannot be undone.`,
        requestedSchema: {
          type: 'object',
          properties: { confirm: { type: 'boolean', title: 'Yes, cancel this order' } },
          required: ['confirm'],
        },
      },
      { timeout: APPROVAL_TIMEOUT_MS },
    );

    // Three possible actions: accept, decline, cancel (dismissed). Only an accept that
    // also ticks the box counts. Everything else, including surprises, means no.
    if (reply.action !== 'accept' || reply.content?.confirm !== true) {
      return ok({ ok: false, reason: 'The user did not approve the cancellation.' });
    }
    return ok(await TOOLS.cancel_order.execute({ orderId }, ctx));
  },
);

// ── Document search from project 05 ──────────────────────────────────────────────
server.registerTool(
  'search_documents',
  {
    description:
      "Search the user's ingested PDF documents and return the most relevant passages, " +
      'with document names and page numbers. Answer only from the passages returned, and ' +
      'cite the document and page. ' +
      'If none are returned, say the documents do not cover it.',
    inputSchema: {
      query: z.string().trim().min(1).max(500)
        .describe('What to look for, as a natural-language question or phrase.'),
      // A cap, because every passage returned lands in somebody else's context window.
      limit: z.number().int().min(1).max(10).default(5)
        .describe('How many passages to return.'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ query, limit }) => {
    try {
      // Imported on first use, not at startup. This pulls in a Postgres client and an
      // embedding model, and the order tools should work without either.
      const [{ hybridSearch }, { answerConfig }, { pool }] = await Promise.all([
        import('../../05-retrieval/src/retrieve.js'),
        import('../../05-retrieval/src/answer.js'),
        import('../../05-retrieval/src/db.js'),
      ]);

      const passages = await hybridSearch({ query, limit });

      // Project 05 had four grounding locks. Only this one survives the move: the
      // others inspected the model's ANSWER, and the answer is now written in an app
      // we don't control. What we can still do is refuse to hand over weak passages.
      const best = Math.max(0, ...passages.map((p) => p.similarity ?? 0));
      if (best < answerConfig.MIN_SIMILARITY) {
        return ok({ passages: [], note: 'Nothing in the documents is relevant enough.' });
      }

      // Project 05's page always knew which document it was searching. A caller here
      // searches all of them at once, and "page 3" alone is not a citation.
      const { rows } = await pool.query(
        `SELECT c.id, COALESCE(d.title, d.filename) AS document
         FROM chunks c JOIN documents d ON d.id = c.document_id
         WHERE c.id = ANY($1::bigint[])`,
        [passages.map((p) => p.id)],
      );
      const documentOf = new Map(rows.map((r) => [Number(r.id), r.document]));

      return ok({
        passages: passages.map(({ id, page, text, similarity }) => ({
          document: documentOf.get(id),
          page,
          similarity: similarity === null ? null : Number(similarity.toFixed(3)),
          text,
        })),
      });
    } catch (err) {
      // Details to stderr for the operator, a plain sentence to the caller. Raw driver
      // errors can carry hostnames and connection details.
      console.error('[search_documents]', err);
      return fail('Document search is unavailable right now. Do not retry.');
    }
  },
);

// ── Start ────────────────────────────────────────────────────────────────────────

// Over stdio, the client closing our stdin IS the shutdown signal. Without this, an open
// database pool keeps the process alive after its client has gone.
process.stdin.on('end', () => process.exit(0));

await server.connect(new StdioServerTransport());
console.error(`▸ mcp server ready, acting for ${userId}`);
