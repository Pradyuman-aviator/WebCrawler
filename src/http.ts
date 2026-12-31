/** Serves MCP over HTTP at /mcp. There is no login, so it stays on this machine. */
import { createServer as createHttpServer, type Server } from "node:http";
import {
  hostHeaderValidation,
  localhostHostValidation,
  localhostOriginValidation,
  originValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { App } from "./app.js";
import { createServer } from "./server.js";

const LOCAL = ["127.0.0.1", "localhost", "[::1]"];

export async function serveHttp(app: App): Promise<{ server: Server; close(): Promise<void> }> {
  const { HTTP_HOST, HTTP_PORT, HTTP_ALLOWED_HOSTS: extra } = app.config;
  const handler = createMcpHandler(() => createServer(app));
  const serve = toNodeHandler(handler);
  const allowed = [...LOCAL, ...extra];
  // A web page in the user's browser must not be able to call the tools.
  const hostOk = extra.length ? hostHeaderValidation(allowed) : localhostHostValidation();
  const originOk = extra.length ? originValidation(allowed) : localhostOriginValidation();
  const server = createHttpServer((request, response) => {
    if (!hostOk(request, response) || !originOk(request, response)) return;
    if (new URL(request.url ?? "/", "http://localhost").pathname !== "/mcp") {
      response.writeHead(404).end("MCP is served at /mcp");
      return;
    }
    serve(request, response).catch((error) => {
      console.error("HTTP request failed:", error);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(HTTP_PORT, HTTP_HOST, done);
  });
  return {
    server,
    async close() {
      await handler.close();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}
