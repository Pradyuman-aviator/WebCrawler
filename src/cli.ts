#!/usr/bin/env node
/** webcrawler [stdio|http]. Logs go to stderr: stdout belongs to MCP. */
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

const mode = process.argv[2] ?? "stdio";
const app = createApp(loadConfig());
let closing = false;
async function stop() {
  if (closing) return;
  closing = true;
  await app.close();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

if (mode === "stdio") {
  process.stdin.on("end", stop);
  process.stdin.on("close", stop);
  await createServer(app).connect(new StdioServerTransport());
} else {
  console.error(`Unknown mode "${mode}". Use: webcrawler stdio`);
  process.exit(1);
}
