/** Wires the parts together. One App serves any number of MCP connections. */
import type { Dispatcher } from "undici";
import { type Browser, LocalBrowser } from "./browser.js";
import type { Config } from "./config.js";
import { Crawls } from "./crawl.js";
import { type Db, openDb } from "./db.js";
import { Jobs } from "./jobs/service.js";
import { type Model, Ollama } from "./model.js";
import { Net } from "./net.js";
import { Pages } from "./pages.js";
import { Scheduler } from "./schedule.js";
import { Watch } from "./watch.js";

export type App = {
  config: Config;
  db: Db;
  net: Net;
  pages: Pages;
  model: Model;
  jobs: Jobs;
  crawls: Crawls;
  watch: Watch;
  scheduler: Scheduler;
  /** Continues crawls a stopped server left, and starts the scheduler if asked. */
  start(): void;
  close(): Promise<void>;
};

export function createApp(
  config: Config,
  parts: { dispatcher?: Dispatcher; browser?: Browser; model?: Model } = {},
): App {
  const db = openDb(config.DATA_DIR);
  const net = new Net(db, config, parts.dispatcher);
  const browser = parts.browser ?? new LocalBrowser(net, config);
  const pages = new Pages(db, net, browser, config);
  const model = parts.model ?? new Ollama(config, db);
  const jobs = new Jobs(db, net, pages, model);
  const crawls = new Crawls(db, net, pages, config);
  const watch = new Watch(jobs.store, net, pages);
  const scheduler = new Scheduler(jobs.store, (source) =>
    source.kind === "page" ? watch.look(source) : jobs.read(source),
  );
  return {
    config,
    db,
    net,
    pages,
    model,
    jobs,
    crawls,
    watch,
    scheduler,
    start() {
      crawls.keepResuming();
      if (config.SCHEDULER) scheduler.start();
    },
    async close() {
      await Promise.all([scheduler.stop(), crawls.close()]);
      await browser.close();
      db.close();
    },
  };
}
