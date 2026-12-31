/**
 * Crash recovery: a crawl server is killed at a random moment, a new one is
 * started on the same data, and the crawl must end with every page read.
 *
 *   npx tsx bench/crash.ts [runs]
 */
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import Database from "better-sqlite3";
import { makeWorld, tempDir } from "../tests/world.js";
import { saveResult } from "./results.js";

const RUNS = Number(process.argv[2] ?? 20);
const PAGES = 25;
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function start(dir: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "stdio"],
    env: {
      ...(process.env as Record<string, string>),
      WEBCRAWLER_DATA_DIR: dir,
      WEBCRAWLER_HOST_DELAY_MS: "60",
      WEBCRAWLER_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
      WEBCRAWLER_MODEL_ENABLED: "0",
      WEBCRAWLER_BROWSER: "off",
    },
  });
  const client = new Client({ name: "crash", version: "1" });
  await client.connect(transport);
  const call = async (name: string, input: Record<string, unknown>) => {
    const { content } = await client.callTool({ name, arguments: input });
    return JSON.parse((content as Array<{ text: string }>)[0]!.text);
  };
  return { client, call, pid: transport.pid! };
}

async function run() {
  const world = await makeWorld();
  const data = tempDir();
  try {
    for (let i = 0; i < PAGES; i += 1)
      world.set(
        `${world.origin}/p/${i}`,
        `<html><head><title>Page ${i}</title></head><body><main><p>${`Words of page ${i} to read. `.repeat(20)}</p><a href="/p/${(i + 1) % PAGES}">a</a><a href="/p/${(i + 7) % PAGES}">b</a></main></body></html>`,
      );
    const first = await start(data.path);
    void first
      .call("crawl", { url: `${world.origin}/p/0`, max_pages: 200, max_depth: 10 })
      .catch(() => {});
    while (!world.seen.some((line) => line.includes("/p/"))) await wait(5);
    await wait(Math.random() * PAGES * 60);
    process.kill(first.pid, "SIGKILL");
    await first.client.close().catch(() => {});
    const before = world.seen.filter((line) => line.includes("/p/")).length;

    const db = new Database(`${data.path}/webcrawler.db`, { readonly: true });
    const { id } = db.prepare("SELECT id FROM crawls").get() as { id: string };
    db.close();
    const second = await start(data.path);
    let end = await second.call("crawl_status", { crawl_id: id });
    for (let i = 0; i < 200 && end.state === "running"; i += 1) {
      await wait(250);
      end = await second.call("crawl_status", { crawl_id: id });
    }
    await second.client.close();
    const read = world.seen.filter((line) => line.includes("/p/"));
    return {
      ok: end.state === "done" && end.pages_read === PAGES && end.pages_failed === 0,
      before,
      again: read.length - new Set(read).size,
    };
  } finally {
    await world.close();
    data.remove();
  }
}

const results: Array<Awaited<ReturnType<typeof run>>> = [];
let left = RUNS;
await Promise.all(
  Array.from({ length: 5 }, async () => {
    while (left-- > 0) results.push(await run());
  }),
);
saveResult("crash_recovery", {
  runs: results.length,
  pages_per_crawl: PAGES,
  recovered: results.filter(({ ok }) => ok).length,
  killed_after_pages: results.map(({ before }) => before).sort((a, b) => a - b),
  pages_read_twice: results.reduce((sum, { again }) => sum + again, 0),
});
process.exit(0);
