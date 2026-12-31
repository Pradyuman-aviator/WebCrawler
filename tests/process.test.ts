/** The real program, started as its own process and used by a real MCP client. */
import { type ChildProcess, spawn } from "node:child_process";
import { request } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, beforeEach, expect, it } from "vitest";
import { chooseTools, TOOLS } from "../src/tools/index.js";
import { makeWorld, tempDir, type World } from "./world.js";

const PORT = 43_917;
let world: World;
let data: ReturnType<typeof tempDir>;
const clients: Client[] = [];
beforeEach(async () => {
  world = await makeWorld();
  data = tempDir();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => {})));
  await world.close();
  data.remove();
});

const env = (more: Record<string, string> = {}) => ({
  ...(process.env as Record<string, string>),
  WEBCRAWLER_DATA_DIR: data.path,
  WEBCRAWLER_HOST_DELAY_MS: "120",
  WEBCRAWLER_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  WEBCRAWLER_MODEL_ENABLED: "0",
  WEBCRAWLER_BROWSER: "off",
  ...more,
});
const args = (mode: string) => ["--import", "tsx", "src/cli.ts", mode];
async function overStdio(more = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: args("stdio"),
    env: env(more),
    stderr: "inherit",
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  clients.push(client);
  return { client, pid: transport.pid! };
}
const call = async (client: Client, name: string, input = {}) => {
  const { content } = await client.callTool({ name, arguments: input });
  return JSON.parse((content as Array<{ text: string }>)[0]!.text);
};
const text =
  "This page holds a few plain words so that the reader has something to keep and compare later on. ".repeat(
    3,
  );

it("serves every tool over stdio, or only the chosen ones", async () => {
  world.set(
    `${world.origin}/`,
    `<html><head><title>Hello</title></head><body><main><h1>Hello</h1><p>${text}</p></main></body></html>`,
  );
  const { client } = await overStdio();
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual(TOOLS.map((tool) => tool.name).sort());
  expect(await call(client, "scrape", { url: `${world.origin}/` })).toMatchObject({
    status: "ok",
    title: "Hello",
  });
  const few = await overStdio({ WEBCRAWLER_TOOLS: "core" });
  expect((await few.client.listTools()).tools).toHaveLength(6);
}, 30_000);

it("serves HTTP on this machine only, and refuses other hosts and web pages", async () => {
  world.set(
    `${world.origin}/`,
    `<html><head><title>Hello</title></head><body><main><h1>Hello</h1><p>${text}</p></main></body></html>`,
  );
  const child: ChildProcess = spawn(process.execPath, args("http"), {
    env: env({ WEBCRAWLER_HTTP_PORT: String(PORT) }),
    stdio: ["ignore", "inherit", "pipe"],
  });
  try {
    await new Promise((done) => child.stderr!.once("data", done));
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`)),
    );
    clients.push(client);
    expect(await call(client, "scrape", { url: `${world.origin}/` })).toMatchObject({
      status: "ok",
      title: "Hello",
    });
    const status = (headers: Record<string, string>) =>
      new Promise((done, fail) => {
        const sent = request(
          { port: PORT, host: "127.0.0.1", path: "/mcp", method: "POST", headers },
          (reply) => {
            reply.resume();
            done(reply.statusCode);
          },
        );
        sent.on("error", fail).end("{}");
      });
    expect(await status({ host: "evil.test" })).toBe(403);
    expect(await status({ host: `127.0.0.1:${PORT}`, origin: "https://evil.test" })).toBe(403);
  } finally {
    child.kill();
  }
}, 30_000);

it("finishes a crawl after the server is killed in the middle", async () => {
  const size = 24;
  for (let i = 0; i < size; i += 1)
    world.set(
      `${world.origin}/p/${i}`,
      `<html><head><title>Page ${i}</title></head><body><main><h1>Page ${i}</h1><p>${text}</p><a href="/p/${(i + 1) % size}">next</a><a href="/p/${(i + 5) % size}">jump</a></main></body></html>`,
    );
  const first = await overStdio();
  const { crawl_id } = await Promise.race([
    call(first.client, "crawl", { url: `${world.origin}/p/0`, max_pages: 100, max_depth: 10 }),
    (async () => {
      while (world.seen.length < 9) await new Promise((done) => setTimeout(done, 20));
      process.kill(first.pid, "SIGKILL");
      return { crawl_id: null };
    })(),
  ]);
  expect(crawl_id).toBeNull();
  const before = world.seen.length;
  expect(before).toBeLessThan(size);
  // The new server is told nothing: it finds the unfinished crawl by itself.
  const second = await overStdio();
  while (world.seen.filter((line) => line.includes("/p/")).length < size)
    await new Promise((done) => setTimeout(done, 100));
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(`${data.path}/webcrawler.db`, { readonly: true });
  const { id } = db.prepare("SELECT id FROM crawls").get() as { id: string };
  db.close();
  let done = await call(second.client, "crawl_status", { crawl_id: id });
  while (done.state === "running") {
    await new Promise((next) => setTimeout(next, 200));
    done = await call(second.client, "crawl_status", { crawl_id: id });
  }
  expect(done).toMatchObject({ status: "ok", state: "done", pages_read: size, pages_failed: 0 });
  const pages = world.seen.filter((line) => line.includes("/p/"));
  // Only the pages in progress when it was killed may be read twice.
  expect(pages.length - new Set(pages).size).toBeLessThanOrEqual(2);
}, 60_000);

it("rejects a tool name that does not exist", () => {
  expect(() => chooseTools("core,scrap")).toThrow(/scrap/);
  expect(chooseTools("core, verify").map((tool) => tool.name)).toContain("verify");
});
