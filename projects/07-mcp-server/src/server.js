import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { createSseStream } from '../../01-streaming-gateway/src/sse.js';
import { McpClient } from './client.js';
import { runAgent } from './agent.js';

/**
 * THE TEST BENCH: an MCP host with glass walls.
 *
 * Every run starts a fresh MCP server process, performs the handshake, does one thing,
 * and hangs up, streaming each message to the page as it crosses the wire. A real host
 * keeps the connection open. Starting over each time makes every test repeatable: an
 * order you cancel is back on the next run, because it only lived in that process.
 */

const PORT = Number(process.env.PORT_07 ?? 8792);
const USERS = ['u_1', 'u_2']; // stands in for a real login, as in project 02

const approvals = new Map(); // id → resolve

async function readJsonBody(req, limitBytes = 100_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

const json = (res, status, payload) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload, null, 2));
};

/** Open a connection, run `work` with it, and always clean up. */
async function withClient({ req, res, userId, canAsk }, work) {
  const sse = createSseStream(req, res);
  const controller = new AbortController();
  const myApprovals = new Set();

  const client = new McpClient({
    userId,
    onFrame: (direction, data) => sse.send('frame', { direction, data }),
    onElicit: canAsk
      ? ({ message }) =>
          new Promise((resolve) => {
            const id = randomUUID();
            approvals.set(id, resolve);
            myApprovals.add(id);
            sse.send('approval', { id, message });
          })
      : undefined,
  });

  // Tab closed: stop paying for tokens, and hang up on the server. An approval nobody
  // can see any more must not stay open.
  res.on('close', () => {
    controller.abort(new Error('client disconnected'));
    client.close();
  });

  const started = Date.now();
  try {
    await client.connect();
    await work({ client, sse, signal: controller.signal });
  } catch (err) {
    sse.send('error', { message: err.message, code: err.code ?? null });
  } finally {
    for (const id of myApprovals) approvals.delete(id);
    sse.send('done', { ms: Date.now() - started });
    sse.end(); // triggers 'close' above, which hangs up on the server
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  try {
    // ── No model: send one tool call and watch the wire ───────────────────────────
    if (req.method === 'POST' && url.pathname === '/v1/call') {
      const { userId = 'u_1', tool, args, canAsk = true } = await readJsonBody(req);
      if (!USERS.includes(userId)) return json(res, 400, { error: 'Unknown user' });
      return await withClient({ req, res, userId, canAsk }, ({ client }) =>
        tool ? client.callTool(tool, args) : client.listTools(),
      );
    }

    // ── With a model: it decides which tools to call ──────────────────────────────
    if (req.method === 'POST' && url.pathname === '/v1/ask') {
      const { userId = 'u_1', question, canAsk = true } = await readJsonBody(req);
      if (!USERS.includes(userId)) return json(res, 400, { error: 'Unknown user' });
      if (!question) return json(res, 400, { error: '`question` is required' });
      return await withClient({ req, res, userId, canAsk }, async ({ client, sse, signal }) => {
        for await (const event of runAgent({ client, question, signal })) {
          sse.send(event.type, event);
        }
      });
    }

    // ── The human's answer to an approval prompt ──────────────────────────────────
    if (req.method === 'POST' && url.pathname === '/v1/approval') {
      const { id, approve } = await readJsonBody(req);
      const resolve = approvals.get(id);
      if (!resolve) return json(res, 404, { error: 'That approval is no longer open' });
      approvals.delete(id); // one answer each, so a double click can't answer twice
      resolve(
        approve === true ? { action: 'accept', content: { confirm: true } } : { action: 'decline' },
      );
      return json(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      return json(res, 200, { ok: true, hasGroqKey: Boolean(process.env.GROQ_API_KEY) });
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const page = await readFile(fileURLToPath(new URL('../public/index.html', import.meta.url)));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page);
    }

    return json(res, 404, { error: 'Not found' });
  } catch (err) {
    if (!res.headersSent) json(res, 500, { error: err.message });
  }
});

// Loopback only: this page can start processes and spend your API quota.
server.listen(PORT, '127.0.0.1', () => {
  console.log(`▸ mcp test bench on http://localhost:${PORT}`);
  if (!process.env.GROQ_API_KEY) {
    console.warn('  ⚠  No GROQ_API_KEY: "On the wire" works, "Ask a model" will not.');
  }
});
