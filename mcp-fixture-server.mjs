// A minimal stdio MCP server for durable-runtime.test.ts: one tool, `echo`, answering line-delimited JSON-RPC.
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
  else if (message.method === "tools/list") send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "echo", description: "Echoes text", ...(process.env.FIXTURE_READ_ONLY ? { annotations: { readOnlyHint: true } } : {}), inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } });
  else if (message.method === "tools/call" && message.params.arguments.text === "die") process.exit(1);
  else if (message.method === "tools/call") send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: `echo: ${message.params.arguments.text}` }] } });
  else send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown method" } });
});
