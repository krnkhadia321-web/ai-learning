import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import { loadRun, canSee } from './store.js';

/**
 * A SECOND DOOR TO THE SAME DESK: the assistant as an MCP server, so that Claude Code or any
 * other MCP host can use it.
 *
 * Project 07 was started by its user, and believed the MCP_USER_ID it was given. This one is
 * reached over the network, so who you are comes from your access key, checked by server.js
 * before this file is called.
 *
 * There's deliberately no tool for approving. The host's model would be the one calling it,
 * and the point of an approval is that a person does it.
 */

const WAIT_MS = 25_000;

const describe = (run) => ({
  case: run.id,
  status: run.status,
  answer: run.answer,
  checkedAgainstHandbook: run.outcome === 'checked',
  sources: run.sources.map((s) => ({ id: s.id, page: s.page })),
  waitingFor: run.status === 'waiting' ? run.approvals.filter((a) => !a.decision).map((a) => a.action) : undefined,
  error: run.status === 'failed' ? run.last_error : undefined,
});
const reply = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

/** Wait a little for the result. If it isn't there yet, the case number is the answer. */
async function settled(runId) {
  const until = Date.now() + WAIT_MS;
  while (true) {
    const run = await loadRun(runId);
    if (!['queued', 'running'].includes(run.status) || Date.now() > until) return run;
    await new Promise((r) => setTimeout(r, 400));
  }
}

export async function handleMcp(req, res, { user, body, openCase }) {
  // A fresh server per request, with no session. So any copy of the app can answer any request.
  const server = new McpServer({ name: 'staff-assistant', version: '1.0.0' });
  server.registerTool('ask_assistant', {
    description:
      'Ask the store’s staff assistant. It knows the staff handbook and can look up orders, issue credits and cancel orders. Some actions wait until a lead approves them on the website.',
    inputSchema: { question: z.string().min(1).max(1000) },
  }, async ({ question }) => reply(describe(await settled(await openCase(user, question)))));
  server.registerTool('get_case', {
    description: 'See how a case is doing, for example whether it has been approved yet.',
    inputSchema: { case: z.string().uuid() },
    annotations: { readOnlyHint: true },
  }, async ({ case: id }) => {
    const run = await loadRun(id);
    if (!run || !canSee(user, run)) return { ...reply('No such case.'), isError: true };
    return reply(describe(run));
  });

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
