import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * AN MCP CLIENT, BY HAND: the phone line from a host to one server.
 *
 * The SDK ships a client, and you'd use it in production. This one exists because the
 * mechanism is the lesson, and the mechanism turns out to be small:
 *
 *   start a child process
 *   write one JSON object per line to its stdin
 *   read one JSON object per line from its stdout
 *   match replies to requests by `id`
 *
 * There are three kinds of message, told apart only by which fields are present:
 *
 *   REQUEST        has `method` and `id`   "do this, and tell me the result"
 *   NOTIFICATION   has `method`, no `id`   "just so you know"
 *   RESPONSE       has `id`, no `method`   "here is your answer"
 *
 * Requests travel in BOTH directions. That surprises people: the server can ask the
 * client something in the middle of a tool call, and cancel_order relies on it.
 */

const SERVER_PATH = fileURLToPath(new URL('./mcp-server.js', import.meta.url));

// Protocol versions are dates. We offer the newest; the server may answer with an older
// one it prefers, and we either speak that or hang up.
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18'];

const REQUEST_TIMEOUT_MS = 30_000;
// Longer than the server's five-minute approval window, so that a slow human doesn't
// look like a hung server.
const TOOL_TIMEOUT_MS = 6 * 60_000;

/**
 * Do NOT pass the whole of process.env to a server you launch. Ours holds
 * GROQ_API_KEY, and an MCP server is often someone else's code. Pass what it needs.
 */
const PASS_THROUGH = [
  // to run at all
  'PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  // for project 05's search
  'PG_URL', 'MIN_SIMILARITY', 'RETRIEVE_CANDIDATES', 'EMBEDDING_MODEL',
  // for TESTING.md B3
  'MCP_STDOUT_GUARD',
];

function childEnv(extra) {
  const env = {};
  for (const key of PASS_THROUGH) if (process.env[key] !== undefined) env[key] = process.env[key];
  return { ...env, ...extra };
}

export class McpClient {
  #child;
  #nextId = 1;
  #pending = new Map(); // id → { resolve, reject, timer }
  #onFrame;
  #onElicit;

  /**
   * @param {object} opts
   * @param {string} [opts.userId]     Who the server should act for.
   * @param {(dir: 'sent'|'received'|'noise'|'stderr', data: unknown) => void} [opts.onFrame]
   * @param {(params: object) => Promise<object>} [opts.onElicit]  Asks the human. Leave
   *   it out and the client tells the server it cannot ask.
   */
  constructor({ userId, onFrame = () => {}, onElicit } = {}) {
    this.#onFrame = onFrame;
    this.#onElicit = onElicit;

    this.#child = spawn(process.execPath, [SERVER_PATH], {
      env: childEnv(userId ? { MCP_USER_ID: userId } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // setEncoding, not chunk.toString(): a ₹ is three bytes and can be split across two
    // chunks. The decoder holds the partial character until the rest arrives.
    this.#child.stdout.setEncoding('utf8');
    this.#child.stderr.setEncoding('utf8');

    // Same rule as project 01's SSE parser: a chunk is not a message. Buffer, and only
    // act on complete lines.
    let buffer = '';
    this.#child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (line) this.#receive(line);
      }
    });

    this.#child.stderr.on('data', (text) => onFrame('stderr', text.trimEnd()));

    // If the server dies, every unanswered request must fail now, not at its timeout.
    this.#child.on('error', (err) => this.#failAll(err));
    this.#child.on('close', (code) => this.#failAll(new Error(`MCP server exited (code ${code})`)));
    this.#child.stdin.on('error', (err) => this.#failAll(err));
  }

  /** The handshake. Nothing else is allowed until it finishes. */
  async connect() {
    const result = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSIONS[0],
      // Capabilities are promises. Claim elicitation only if we can really ask someone.
      capabilities: this.#onElicit ? { elicitation: { form: {} } } : {},
      clientInfo: { name: 'hand-written-client', version: '1.0.0' },
    });
    if (!PROTOCOL_VERSIONS.includes(result.protocolVersion)) {
      this.close();
      throw new Error(`Server speaks MCP ${result.protocolVersion}, which this client does not`);
    }
    this.#send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return result;
  }

  async listTools() {
    const tools = [];
    let cursor;
    do {
      const page = await this.request('tools/list', cursor ? { cursor } : {});
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  }

  callTool(name, args = {}) {
    return this.request('tools/call', { name, arguments: args }, TOOL_TIMEOUT_MS);
  }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} got no reply within ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#send({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** Closing stdin tells the server to stop. If it doesn't, stop it. */
  close() {
    this.#child.stdin.end();
    const timer = setTimeout(() => this.#child.kill(), 2_000);
    this.#child.once('close', () => clearTimeout(timer));
  }

  #send(message) {
    if (!this.#child.stdin.writable) {
      this.#failAll(new Error('MCP server is not running'));
      return;
    }
    this.#onFrame('sent', message);
    // JSON.stringify escapes newlines inside strings, so one message is always one line.
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      // Something printed to stdout that isn't a message. Skip it and carry on, which is
      // what the SDK's client does too. If a real reply was stuck to the end of this
      // line, it is gone, and its caller will time out. See stdout-guard.js.
      this.#onFrame('noise', line);
      return;
    }
    this.#onFrame('received', message);

    if (message.method) {
      if (message.id !== undefined) this.#answer(message); // the server is asking US
      return; // otherwise a notification, and we act on none of them
    }

    const waiting = this.#pending.get(message.id);
    if (!waiting) return; // a reply to something we already gave up on
    this.#pending.delete(message.id);
    clearTimeout(waiting.timer);

    if (message.error) {
      const err = new Error(message.error.message);
      err.code = message.error.code;
      waiting.reject(err);
    } else {
      waiting.resolve(message.result);
    }
  }

  /** Handle a request that came FROM the server. */
  async #answer({ id, method, params }) {
    const reply = (body) => this.#send({ jsonrpc: '2.0', id, ...body });

    if (method === 'ping') return reply({ result: {} });
    if (method === 'elicitation/create' && this.#onElicit) {
      try {
        return reply({ result: await this.#onElicit(params) });
      } catch {
        return reply({ result: { action: 'cancel' } }); // couldn't ask is not a yes
      }
    }
    return reply({ error: { code: -32601, message: `Method not found: ${method}` } });
  }

  #failAll(err) {
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.#pending.clear();
  }
}

/** Tool results are a list of content blocks. Ours are all text. */
export const resultText = (result) =>
  (result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
