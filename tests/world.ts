/** A small made-up web: one local server that answers for any host name. */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Agent, type Dispatcher } from "undici";
import type { z } from "zod";
import { type App, createApp } from "../src/app.js";
import type { Browser } from "../src/browser.js";
import { loadConfig } from "../src/config.js";
import type { Model } from "../src/model.js";
import { createServer as createMcp } from "../src/server.js";

type Reply = { status?: number; body?: string; headers?: Record<string, string> };
type Route =
  | string
  | Reply
  | ((request: {
      url: string;
      method: string;
      body: string;
      headers: IncomingMessage["headers"];
    }) => string | Reply);

export type World = {
  /** Address of the server itself, for programs that make their own requests. */
  origin: string;
  dispatcher: Dispatcher;
  routes: Map<string, Route>;
  /** Every request, in order, as "GET https://host/path". */
  seen: string[];
  set(url: string, route: Route): void;
  close(): Promise<void>;
};

export async function makeWorld(): Promise<World> {
  const routes = new Map<string, Route>();
  const seen: string[] = [];
  const server = createServer((request, response) => {
    const origin = (request.headers["x-origin"] as string) ?? `http://${request.headers.host}`;
    const url = `${origin}${request.url}`;
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      seen.push(`${request.method} ${url}`);
      const route = routes.get(url) ??
        routes.get(url.split("?")[0]!) ?? { status: 404, body: "missing" };
      const made =
        typeof route === "function"
          ? route({
              url,
              method: request.method!,
              body: Buffer.concat(chunks).toString(),
              headers: request.headers,
            })
          : route;
      const reply: Reply = typeof made === "string" ? { body: made } : made;
      const json = /^\s*[[{]/.test(reply.body ?? "");
      response.writeHead(reply.status ?? 200, {
        "content-type": json
          ? "application/json"
          : url.endsWith(".xml")
            ? "application/xml"
            : "text/html; charset=utf-8",
        ...reply.headers,
      });
      response.end(reply.body ?? "");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const agent = new Agent();
  const dispatcher = agent.compose((dispatch) => (options, handler) => {
    const headers = Object.fromEntries(new Headers(options.headers as Record<string, string>));
    return dispatch(
      { ...options, origin: local, headers: { ...headers, "x-origin": String(options.origin) } },
      handler,
    );
  });
  return {
    origin: local,
    dispatcher,
    routes,
    seen,
    set: (url, route) => void routes.set(url, route),
    async close() {
      await agent.close();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

/** A model whose answers the test decides. */
export class FakeModel implements Model {
  asked: Array<{ task: string; page: string }> = [];
  constructor(private readonly answer: (question: { task: string; page: string }) => unknown) {}
  state = async () => "ready" as const;
  async ask<S extends z.ZodType>({
    task,
    page,
    schema,
  }: {
    task: string;
    page: string;
    schema: S;
  }) {
    this.asked.push({ task, page });
    const parsed = schema.safeParse(this.answer({ task, page }));
    return parsed.success ? parsed.data : null;
  }
}
const noModel: Model = { state: async () => "off", ask: async () => null };
const noRender: Browser = {
  render: async () => {
    throw new Error("This test does not expect a browser.");
  },
  close: async () => {},
};

export type Bench = {
  world: World;
  app: App;
  /** Calls a tool through a real MCP client and returns its result. */
  // biome-ignore lint/suspicious/noExplicitAny: results are checked by the tests.
  call(name: string, input?: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
};
export const testConfig = (more: Record<string, string> = {}) =>
  loadConfig({
    WEBCRAWLER_DATA_DIR: ":memory:",
    WEBCRAWLER_HOST_DELAY_MS: "0",
    WEBCRAWLER_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
    ...more,
  });

export async function makeBench(
  parts: { model?: Model; browser?: Browser; env?: Record<string, string> } = {},
): Promise<Bench> {
  const world = await makeWorld();
  const app = createApp(testConfig(parts.env), {
    dispatcher: world.dispatcher,
    browser: parts.browser ?? noRender,
    model: parts.model ?? noModel,
  });
  const { call, close } = await connect(app);
  let open = true;
  return {
    world,
    app,
    call,
    async close() {
      if (!open) return;
      open = false;
      await close();
      await app.close();
      await world.close();
    },
  };
}

/** A real MCP client on an app in this process. */
export async function connect(app: App) {
  const [near, far] = InMemoryTransport.createLinkedPair();
  await createMcp(app).connect(far);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(near);
  return {
    async call(name: string, input: Record<string, unknown> = {}) {
      const result = await client.callTool({ name, arguments: input }, { timeout: 600_000 });
      const [first] = result.content as Array<{ text: string }>;
      // Input that does not fit is answered by the MCP library in plain text.
      const body = first!.text.startsWith("{") ? JSON.parse(first!.text) : { message: first!.text };
      return { ...body, isError: result.isError ?? false };
    },
    close: () => client.close(),
  };
}

export function tempDir(): { path: string; remove(): void } {
  const path = mkdtempSync(join(tmpdir(), "webcrawler-test-"));
  return {
    path,
    remove: () => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

/** A careers page in one of a few layouts. */
export function listPage(
  jobs: Array<{ id: string; title: string; place: string }>,
  layout: "cards" | "table" = "cards",
) {
  const items = jobs.map((job) =>
    layout === "cards"
      ? `<div class="card"><h3 class="job-title">${job.title}</h3><span class="job-place">${job.place}</span><a href="/careers/${job.id}">View job</a></div>`
      : `<tr class="row"><td class="role"><a href="/careers/${job.id}">${job.title}</a></td><td class="where">${job.place}</td></tr>`,
  );
  const list =
    layout === "cards"
      ? `<section>${items.join("")}</section>`
      : `<table>${items.join("")}</table>`;
  return `<!doctype html><html><head><title>Careers at Acme</title></head><body><nav><a href="/">Home</a><a href="/about">About Acme</a></nav>
  <h1>Careers at Acme</h1><p>We make useful things together with people from many places, and we would like to meet you. These are our open positions right now.</p>${list}<footer>Acme</footer></body></html>`;
}
export const someJobs = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => ({
    id: `job-${from + i}`,
    title: `${["Backend Engineer", "Data Analyst", "Product Designer", "QA Engineer", "Sales Manager"][(from + i) % 5]} ${from + i + 1}`,
    place: ["Bengaluru", "Pune", "Remote"][(from + i) % 3]!,
  }));
