import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { initSchema, createRun, decide, overview, reset, logEvent, pool } from './store.js';
import { ring, closeQueue } from './queue.js';

/**
 * THE FRONT DESK. Opens cases, takes signatures, shows what's on file.
 *
 * It never runs the agent, so it answers at once however long a run takes. The page asks for
 * the current state every second instead of holding a stream open (project 01). With the
 * state in a database there is nothing to lose: close the tab, come back tomorrow, and it's
 * all still there.
 *
 * For convenience it also starts a worker, so that you can kill it from the page. In
 * production workers are deployed separately and restarted by something like Kubernetes.
 */

const PORT = Number(process.env.PORT_08 ?? 8793);
const CRASH_POINTS = ['after_first_step', 'mid_credit'];
const UUID = /^[0-9a-f-]{36}$/;

// ── The worker ───────────────────────────────────────────────────────────────────
let worker = null;
function startWorker() {
  if (worker) return;
  // 'ipc' gives the worker a line to this process, so it stops if we disappear.
  const child = spawn(process.execPath, [fileURLToPath(new URL('./worker.js', import.meta.url))], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  child.on('exit', () => {
    console.log(`▸ worker ${child.pid} is gone`);
    if (worker === child) worker = null;
  });
  worker = child;
}

// ── HTTP ─────────────────────────────────────────────────────────────────────────
async function readJsonBody(req, limitBytes = 20_000) {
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
  res.end(JSON.stringify(payload));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;

  try {
    // Any website you visit can make your browser POST to localhost, and here a POST can
    // approve spending. But a page on another site can't send this content type without the
    // browser asking us first, and we never say yes.
    if (req.method === 'POST' && req.headers['content-type'] !== 'application/json') {
      return json(res, 415, { error: 'Send application/json' });
    }

    if (route === 'POST /v1/runs') {
      const { question, crash = null, unsafe = false } = await readJsonBody(req);
      if (typeof question !== 'string' || !question.trim() || question.length > 1000) {
        return json(res, 400, { error: '`question` is required, up to 1000 characters' });
      }
      if (crash !== null && !CRASH_POINTS.includes(crash)) {
        return json(res, 400, { error: 'Unknown crash point' });
      }
      // Save first, ring second. The other way round, a worker could be sent to a run that
      // doesn't exist yet.
      const run = await createRun({ question, crash, unsafe: unsafe === true });
      const rang = await ring(run);
      await logEvent(run.id, rang ? 'saved and queued' : 'saved. Queue unreachable, a worker will find it');
      return json(res, 202, { id: run.id }); // 202: accepted, not finished
    }

    if (route === 'POST /v1/approvals') {
      const { runId, seq, idx, approve } = await readJsonBody(req);
      if (!UUID.test(runId) || !Number.isInteger(seq) || !Number.isInteger(idx) || typeof approve !== 'boolean') {
        return json(res, 400, { error: 'runId, seq, idx and approve are required' });
      }
      const run = await decide({ runId, seq, idx, decision: approve ? 'approved' : 'declined' });
      if (!run) return json(res, 409, { error: 'That question has already been answered' });
      await logEvent(runId, `a person ${approve ? 'approved' : 'declined'}`);
      await ring(run);
      return json(res, 200, { ok: true });
    }

    if (route === 'GET /v1/state') {
      const id = url.searchParams.get('run');
      const state = await overview(UUID.test(id) ? id : null);
      return json(res, 200, { worker: worker?.pid ?? null, ...state });
    }

    if (route === 'POST /v1/worker') {
      const { action } = await readJsonBody(req);
      if (action === 'kill') worker?.kill('SIGKILL'); // no warning, like a power cut
      if (action === 'start') startWorker();
      return json(res, 200, { ok: true });
    }

    if (route === 'POST /v1/reset') {
      await reset();
      return json(res, 200, { ok: true });
    }

    if (route === 'GET /') {
      const page = await readFile(new URL('../public/index.html', import.meta.url));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page);
    }

    return json(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('[error]', err.message || err.code);
    if (!res.headersSent) json(res, 500, { error: err.message || err.code });
  }
});

try {
  await initSchema();
} catch (err) {
  console.error(
    `\n  ⚠  Postgres unreachable (${err.code ?? err.message}). Start it with:\n` +
      `     npm run db:up --workspace=08-durable-agent\n`,
  );
  process.exit(1);
}

// Loopback only. There is no login: whoever can reach this page can approve things.
server.listen(PORT, '127.0.0.1', () => {
  console.log(`▸ durable agent on http://localhost:${PORT}`);
  if (!process.env.GROQ_API_KEY) console.warn('  ⚠  No GROQ_API_KEY: runs will fail.');
  startWorker();
});

async function stop() {
  server.close();
  worker?.disconnect();
  await Promise.allSettled([closeQueue(), pool.end()]);
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
