/** Wires the parts together. One App serves any number of MCP connections. */
import type { Dispatcher } from "undici";
import { type Browser, LocalBrowser } from "./browser.js";
import type { Config } from "./config.js";
import { type Db, openDb } from "./db.js";
import { Jobs } from "./jobs/service.js";
import { Net } from "./net.js";
import { Pages } from "./pages.js";

export type App = {
  config: Config;
  db: Db;
  net: Net;
  pages: Pages;
  jobs: Jobs;
  close(): Promise<void>;
};

export function createApp(
  config: Config,
  parts: { dispatcher?: Dispatcher; browser?: Browser } = {},
): App {
  const db = openDb(config.DATA_DIR);
  const net = new Net(db, config, parts.dispatcher);
  const browser = parts.browser ?? new LocalBrowser(net, config);
  const pages = new Pages(db, net, browser, config);
  const jobs = new Jobs(db, net, pages);
  return {
    config,
    db,
    net,
    pages,
    jobs,
    async close() {
      await browser.close();
      db.close();
    },
  };
}
