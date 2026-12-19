import { McpClient, resultText } from '../src/client.js';

/**
 * Call one tool from the terminal and print the conversation.
 *
 *   node scripts/call.js <tool> '<json arguments>'
 *
 * Acts as MCP_USER_ID, or u_1. It has nobody to ask for approval, and says so in the
 * handshake, so cancel_order will refuse.
 */
const [tool, args = '{}'] = process.argv.slice(2);

const LABELS = {
  sent: 'host → server ',
  received: 'server → host ',
  noise: '⚠ NOT A MESSAGE',
  stderr: 'server log    ',
};

const client = new McpClient({
  userId: process.env.MCP_USER_ID || 'u_1',
  onFrame: (direction, data) => {
    const line = typeof data === 'string' ? data : JSON.stringify(data);
    console.log(`${LABELS[direction]}  ${line.length > 200 ? `${line.slice(0, 200)}…` : line}`);
  },
});

try {
  await client.connect();
  if (tool) {
    const result = await client.callTool(tool, JSON.parse(args));
    console.log(`\n${result.isError ? 'TOOL ERROR' : 'RESULT'}: ${resultText(result)}`);
  } else {
    for (const t of await client.listTools()) console.log(`\n${t.name}\n  ${t.description}`);
  }
} catch (err) {
  console.error(`\nFAILED: ${err.message}`);
  process.exitCode = 1;
} finally {
  client.close();
}
