/**
 * Calls one tool through a real MCP client over stdio.
 *
 *   npx tsx bench/call.ts <tool> '<json input>'
 */
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const [, , name = "", input = "{}"] = process.argv;
const client = new Client({ name: "webcrawler-call", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "stdio"],
    env: process.env as Record<string, string>,
  }),
);
if (name)
  console.log(
    JSON.stringify(
      await client.callTool({ name, arguments: JSON.parse(input) }, { timeout: 180_000 }),
      null,
      1,
    ),
  );
else console.log(JSON.stringify((await client.listTools()).tools, null, 1));
await client.close();
