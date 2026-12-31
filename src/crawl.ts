/**
 * Whole-site crawls. Crawlee's BasicCrawler and its request queue on disk do
 * the work: order, retries, depth, duplicates and picking up after a crash.
 * Each page is loaded by Pages, so it passes the same checks as any other.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  BasicCrawler,
  type BasicCrawlerOptions,
  EnqueueStrategy,
  LogLevel,
  log,
  MemoryStorageBackend,
  NonRetryableError,
  RequestQueue,
} from "@crawlee/basic";
import { FileSystemStorageBackend } from "@crawlee/fs-storage";
import type { Config } from "./config.js";
import { linksOf, readContent } from "./content.js";
import { type Db, newId } from "./db.js";
import { CrawlError, toCrawlError } from "./errors.js";
import type { Net } from "./net.js";
import type { Pages } from "./pages.js";

// Crawlee writes to stdout, which belongs to MCP.
log.setLevel(LogLevel.OFF);

export type CrawlInput = {
  url: string;
  maxPages: number;
  maxDepth: number;
  /** Only follow links whose address contains this. */
  include?: string;
};
export type Crawl = {
  id: string;
  input: string;
  state: "running" | "done" | "failed";
  message: string | null;
  lease_until: number;
  started_at: number;
  finished_at: number | null;
};
export type CrawledPage = {
  url: string;
  state: "ok" | "failed" | "needs_user";
  title: string | null;
  chars: number | null;
  via: string | null;
  error: string | null;
};

const LEASE = 15_000;
/** Trying again helps with these only. */
const PASSING = new Set(["timeout", "network", "http_error"]);
const FILES =
  /\.(?:pdf|zip|gz|png|jpe?g|gif|svg|webp|ico|css|js|mp[34]|webm|woff2?|exe|dmg|docx?|xlsx?|pptx?)(?:\?|$)/i;
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class Crawls {
  private readonly running = new Map<string, { crawler?: BasicCrawler; done: Promise<void> }>();
  private closing = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly db: Db,
    private readonly net: Net,
    private readonly pages: Pages,
    private readonly config: Config,
  ) {}

  start(input: CrawlInput): string {
    const url = this.net.checkUrl(input.url).toString();
    const id = newId("crawl");
    this.db
      .prepare("INSERT INTO crawls(id,kind,input,state,started_at) VALUES (?,?,?,'running',?)")
      .run(id, "site", JSON.stringify({ ...input, url }), Date.now());
    this.resume(id);
    return id;
  }

  get(id: string): Crawl {
    this.resume(id);
    const row = this.db.prepare("SELECT * FROM crawls WHERE id=?").get(id) as Crawl | undefined;
    if (!row)
      throw new CrawlError(
        "not_found",
        `There is no crawl ${id}.`,
        "Call crawl with a url to start one.",
      );
    return row;
  }
  pagesOf(id: string): CrawledPage[] {
    return this.db
      .prepare("SELECT * FROM crawl_pages WHERE crawl_id=? ORDER BY rowid")
      .all(id) as CrawledPage[];
  }

  /** Continues crawls that a stopped server left, once their lease has run out. */
  keepResuming(): void {
    this.resumeAll();
    this.timer = setInterval(() => this.resumeAll(), LEASE).unref();
  }
  private resumeAll(): void {
    const rows = this.db.prepare("SELECT id FROM crawls WHERE state='running'").all();
    for (const { id } of rows as Array<{ id: string }>) this.resume(id);
  }

  /** Waits until the crawl ends or the time is up. */
  async wait(id: string, ms: number): Promise<void> {
    const work = this.running.get(id);
    if (work) await Promise.race([work.done, new Promise((done) => setTimeout(done, ms).unref())]);
  }

  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.timer);
    const work = [...this.running.values()];
    for (const { crawler } of work) crawler?.stop();
    await Promise.race([
      Promise.all(work.map(({ done }) => done)),
      new Promise((done) => setTimeout(done, 3000).unref()),
    ]);
  }

  private resume(id: string): void {
    if (this.running.has(id) || this.closing) return;
    // Only the server that gets the lease works on the crawl.
    const now = Date.now();
    const mine = this.db
      .prepare("UPDATE crawls SET lease_until=? WHERE id=? AND state='running' AND lease_until<?")
      .run(now + LEASE, id, now).changes;
    if (!mine) return;
    const renew = setInterval(() => {
      if (this.db.open)
        this.db.prepare("UPDATE crawls SET lease_until=? WHERE id=?").run(Date.now() + LEASE, id);
    }, LEASE / 3);
    const work: { crawler?: BasicCrawler; done: Promise<void> } = { done: Promise.resolve() };
    this.running.set(id, work);
    work.done = this.run(id, work)
      .catch((error) => {
        if (this.db.open && !this.closing) this.finish(id, "failed", toCrawlError(error).message);
      })
      .finally(() => {
        clearInterval(renew);
        this.running.delete(id);
        // Closing gives the lease back, so the next server need not wait.
        if (this.closing && this.db.open)
          this.db.prepare("UPDATE crawls SET lease_until=0 WHERE id=?").run(id);
      });
  }

  private async run(id: string, work: { crawler?: BasicCrawler }): Promise<void> {
    const row = this.db.prepare("SELECT input FROM crawls WHERE id=?").get(id) as Crawl;
    const input = JSON.parse(row.input) as CrawlInput;
    const before = this.count(id);
    const { DATA_DIR } = this.config;
    const folder = DATA_DIR === ":memory:" ? null : join(DATA_DIR, "crawls", id);
    if (before < input.maxPages) {
      const storageBackend = folder
        ? new FileSystemStorageBackend({ localDataDirectory: folder })
        : new MemoryStorageBackend();
      const queue = await RequestQueue.open({ name: "pages" }, { storageBackend });
      work.crawler = this.crawler(id, input, {
        storageBackend,
        requestManager: queue,
        maxRequestsPerCrawl: input.maxPages - before,
      });
      if (this.closing) return;
      await work.crawler.run([input.url]);
      if (this.closing) return;
    }
    const pages = this.pagesOf(id);
    const read = pages.filter((page) => page.state === "ok").length;
    const lost = pages.length - read;
    if (!read) this.finish(id, "failed", pages[0]?.error ?? "No page could be read.");
    else
      this.finish(
        id,
        "done",
        `Read ${read} pages.${lost ? ` ${lost} could not be read.` : ""}${pages.length >= input.maxPages ? ` Stopped at the limit of ${input.maxPages}; the site may have more.` : ""}`,
      );
    if (folder) rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }

  private finish(id: string, state: "done" | "failed", message: string): void {
    this.db
      .prepare("UPDATE crawls SET state=?, message=?, finished_at=? WHERE id=?")
      .run(state, message, Date.now(), id);
  }

  private count(id: string): number {
    const row = this.db.prepare("SELECT COUNT(*) n FROM crawl_pages WHERE crawl_id=?").get(id);
    return (row as { n: number }).n;
  }

  private crawler(id: string, input: CrawlInput, options: BasicCrawlerOptions): BasicCrawler {
    const save = this.db.prepare(
      `INSERT OR REPLACE INTO crawl_pages(crawl_id,url,state,title,chars,via,error,at)
       VALUES (@id,@url,@state,@title,@chars,@via,@error,@at)`,
    );
    const blank = { id, title: null, chars: null, via: null, error: null };
    return new BasicCrawler({
      ...options,
      // One host is read one page at a time anyway: Net gives out the turns.
      maxConcurrency: 2,
      maxCrawlDepth: input.maxDepth,
      maxRequestRetries: 2,
      requestHandlerTimeoutSecs: 150,
      requestHandler: async ({ request, addRequests }) => {
        try {
          const page = await this.pages.load(request.url);
          const content = await readContent(page);
          // "acme.com" that moves to "www.acme.com" is still the same site.
          if (request.crawlDepth === 0 && page.finalUrl !== input.url) {
            input.url = page.finalUrl;
            this.db.prepare("UPDATE crawls SET input=? WHERE id=?").run(JSON.stringify(input), id);
          }
          await addRequests(
            linksOf(page.body, page.finalUrl).map(({ url }) => url),
            {
              strategy: EnqueueStrategy.SameHostname,
              baseUrl: input.url,
              exclude: [FILES],
              ...(input.include ? { include: [new RegExp(literal(input.include), "i")] } : {}),
            },
          );
          save.run({
            ...blank,
            url: request.url,
            state: "ok",
            title: content.title,
            chars: content.markdown.length,
            via: page.via,
            at: Date.now(),
          });
        } catch (error) {
          const known = toCrawlError(error);
          throw PASSING.has(known.code)
            ? known
            : new NonRetryableError(known.message, { cause: known });
        }
      },
      failedRequestHandler: ({ request }, error) => {
        const known = toCrawlError(error);
        save.run({
          ...blank,
          url: request.url,
          state: known.code === "needs_user" ? "needs_user" : "failed",
          error: known.message,
          at: Date.now(),
        });
      },
    });
  }
}
