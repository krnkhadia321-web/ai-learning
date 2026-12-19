/**
 * STDOUT IS THE PHONE LINE. Import this file FIRST.
 *
 * Over the stdio transport, every line this process writes to stdout is read by the
 * client as a protocol message. One `console.log('debug')` anywhere, including inside
 * a library, puts a line that isn't JSON into the middle of the conversation.
 *
 * This is not hypothetical here: project 05's embeddings.js logs
 * "▸ embedding model ready" when the model loads. Perfectly fine in a web server,
 * a protocol violation in this one.
 *
 * How bad is it? Measured: a stray COMPLETE line is skipped by our client and by the SDK's.
 * Text with NO newline is worse. It glues itself to the front of the next message, that
 * message stops being valid JSON, and the caller waits for a reply that was thrown away.
 *
 * So send the console methods that use stdout to stderr instead. The MCP SDK writes its
 * messages with process.stdout.write, so it is unaffected.
 *
 * It's a separate module because ES imports run before the importing file's own code.
 * Written at the top of mcp-server.js, it would run AFTER every import had finished.
 */
if (process.env.MCP_STDOUT_GUARD !== 'off') { // 'off' exists only for TESTING.md B3
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
}
