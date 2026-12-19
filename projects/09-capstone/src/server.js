import { config } from './config.js'; // first, see that file
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { trace } from '@opentelemetry/api';

import { createSseStream } from '../../01-streaming-gateway/src/sse.js';
import { startTracing, flushTraces, currentTraceparent } from './tracing.js';
import { whoIs, logIn, logOut, sessionCookie } from './auth.js';
import { spentToday } from './budget.js';
import { handleMcp } from './mcp.js';
import { ring, listen, announce, closeLive, isConnected } from './live.js';
import * as store from './store.js';

/**
 * THE FRONT DESK. Checks who you are, opens cases, takes signatures, shows what's on file. It
 * never runs the agent, so it stays quick and small however much work there is.
 */

startTracing('capstone-app');

const CRASH_POINTS = ['mid_answer', 'mid_credit'];
const UUID = /^[0-9a-f-]{36}$/;
const PAGES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'] };

// ── Small helpers ────────────────────────────────────────────────────────────────
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function readJson(req) {
  // Sent by a form on another website, a request can't have this content type (project 08).
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send application/json');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 20_000) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object') return body;
  } catch { /* reported below */ }
  throw new HttpError(400, 'Body must be a JSON object');
}

function json(res, status, payload, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(payload));
}

/** Save first, ring second (project 08). The page and the MCP door both come through here. */
const openCase = (user, question, { useCache = true, crash = null } = {}) =>
  trace.getTracer('capstone').startActiveSpan('open case', async (span) => {
    try {
      if (typeof question !== 'string' || !question.trim() || question.length > 1000) {
        throw new HttpError(400, '`question` is required, up to 1000 characters');
      }
      if (crash !== null && !(config.demo && CRASH_POINTS.includes(crash))) throw new HttpError(400, 'Unknown crash point');
      const run = await store.createRun({
        userId: user.id, question, crash, traceparent: currentTraceparent(), useCache: useCache === true && !crash,
      });
      const rang = await ring(run);
      await store.logEvent(run.id, rang ? `saved and queued for ${user.id}` : 'saved. Queue unreachable, a worker will find it', 'app');
      return run.id;
    } finally {
      span.end();
    }
  });

/** The run, if it exists and this person may see it. Otherwise the same 404 for both. */
async function visibleRun(user, id) {
  const run = UUID.test(id) ? await store.loadRun(id) : null;
  if (!run || !store.canSee(user, run)) throw new HttpError(404, 'No such case');
  return run;
}

// ── Live updates ─────────────────────────────────────────────────────────────────
const live = new EventEmitter().setMaxListeners(0);
const openStreams = new Set();
listen((message) => live.emit(message.runId, message));

/**
 * Drafts and "something changed". Nothing here is needed for correctness: the page reads the
 * real state from /v1/state, and also every few seconds in case a message was missed.
 *
 * Project 01 stopped the model when the browser went away. Here that would be wrong. The case
 * belongs to the office, not to the tab, so closing the tab changes nothing. Stopping the work
 * is something you ask for, with /v1/cancel.
 */
function streamLive(req, res, runId) {
  const sse = createSseStream(req, res);
  const forward = ({ type, text }) => { if (type !== 'cancel') sse.send(type, { text }); };
  live.on(runId, forward);
  openStreams.add(sse);
  res.on('close', () => { live.off(runId, forward); openStreams.delete(sse); });
}

// ── Routes ───────────────────────────────────────────────────────────────────────
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /healthz') return json(res, 200, { ok: true }); // is the process alive?
  if (route === 'GET /readyz') { // should it be sent traffic?
    // Redis is reported, not required. Without it cases are still saved and still finished,
    // and taking every copy of the app out of service would turn a slow day into an outage.
    const database = await store.pool.query('SELECT 1 FROM users LIMIT 1').then(() => true, () => false);
    return json(res, database ? 200 : 503, { database, redis: isConnected() });
  }

  const page = req.method === 'GET' && Object.hasOwn(PAGES, url.pathname) && PAGES[url.pathname];
  if (page) {
    const body = await readFile(new URL(`../public/${page[0]}`, import.meta.url));
    res.writeHead(200, {
      'Content-Type': `${page[1]}; charset=utf-8`,
      // Even if an attacker's text ended up in the page as a script, it would not run.
      'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(body);
  }

  if (route === 'POST /v1/login') {
    const { key } = await readJson(req);
    const secret = typeof key === 'string' ? await logIn(key) : null;
    if (!secret) throw new HttpError(401, 'That key is not valid');
    return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(secret, { secure: !config.demo }) });
  }

  // ── Everything below needs to know who you are ─────────────────────────────────
  if (url.pathname === '/mcp') {
    // Keys only. A cookie is sent by the browser whether or not the person meant it.
    const user = await whoIs(req, { allowCookie: false });
    if (!user) return json(res, 401, { error: 'Send your access key' }, { 'WWW-Authenticate': 'Bearer' });
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' }, { Allow: 'POST' });
    return handleMcp(req, res, { user, body: await readJson(req), openCase });
  }

  const user = await whoIs(req);
  if (!user) throw new HttpError(401, 'Please log in');

  switch (route) {
    case 'POST /v1/logout':
      await logOut(req);
      return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(null, { secure: !config.demo }) });

    case 'GET /v1/state': {
      const id = url.searchParams.get('run');
      const [all, spend, run] = await Promise.all([
        store.overview(user), spentToday(user.id), UUID.test(id) ? store.runDetail(user, id) : null]);
      return json(res, 200, { user, demo: config.demo, spend, ...all, run });
    }

    case 'GET /v1/live': {
      const run = await visibleRun(user, url.searchParams.get('run'));
      return streamLive(req, res, run.id);
    }

    case 'POST /v1/runs': {
      const { question, useCache, crash } = await readJson(req);
      return json(res, 202, { id: await openCase(user, question, { useCache, crash }) });
    }

    case 'POST /v1/cancel': {
      const run = await visibleRun(user, (await readJson(req)).runId);
      if (!(await store.cancelRun(run.id))) throw new HttpError(409, 'It has already finished');
      await announce({ type: 'cancel', runId: run.id });
      await store.logEvent(run.id, `cancelled by ${user.id}`, 'app');
      await announce({ type: 'changed', runId: run.id });
      return json(res, 200, { ok: true });
    }

    case 'POST /v1/approvals': {
      const { runId, seq, idx, approve } = await readJson(req);
      if (!Number.isInteger(seq) || !Number.isInteger(idx) || typeof approve !== 'boolean') {
        throw new HttpError(400, 'runId, seq, idx and approve are required');
      }
      const run = await visibleRun(user, runId);
      if (user.role !== 'lead') throw new HttpError(403, 'Only a lead can decide this');
      // Two people, always. Otherwise one stolen lead account could both ask and approve.
      if (run.user_id === user.id) throw new HttpError(403, 'You opened this case, so another lead has to decide');
      const woken = await store.decide({ runId, seq, idx, decision: approve ? 'approved' : 'declined', userId: user.id });
      if (!woken) throw new HttpError(409, 'That question is no longer open');
      await store.logEvent(runId, `${user.id} ${approve ? 'approved' : 'declined'}`, 'app');
      await ring(woken);
      await announce({ type: 'changed', runId });
      return json(res, 200, { ok: true });
    }

    case 'POST /v1/demo/reset':
      if (!config.demo) break;
      await store.resetDemo();
      return json(res, 200, { ok: true });
  }
  throw new HttpError(404, 'Not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!err.status) console.error('[app]', err);
    // Our own messages are written to be read. Anything unexpected stays in the log.
    if (!res.headersSent) json(res, err.status ?? 500, { error: err.status ? err.message : 'Something went wrong' });
    else res.end();
  });
});

server.listen(config.port, () => {
  console.log(`▸ capstone on http://localhost:${config.port}${config.demo ? '  (demo mode: the access keys are public)' : ''}`);
  if (!process.env.GROQ_API_KEY) console.warn('  ⚠  No GROQ_API_KEY: cases will fail.');
});

async function stop() {
  setTimeout(() => process.exit(1), 8_000).unref();
  const closed = new Promise((resolve) => server.close(resolve));
  // server.close() waits for open requests, and a live stream never ends by itself. Browsers
  // reconnect on their own, to whichever copy of the app is up.
  for (const sse of openStreams) sse.end();
  setTimeout(() => server.closeIdleConnections(), 200); // or each lingers for 5 seconds more
  await closed;
  await Promise.allSettled([flushTraces(), closeLive(), store.pool.end()]);
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
