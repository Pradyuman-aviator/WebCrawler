/**
 * Renders pages that plain HTTP cannot read, with Crawlee's browser pool and
 * the Chrome or Edge that is already installed. The browser has no way out of
 * its own: all its traffic passes a small local proxy with the same address
 * check as plain requests.
 */
import { createServer, request, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { BrowserPool, PlaywrightPlugin } from "@crawlee/browser-pool";
import { chromium, type LaunchOptions, type Page, type Route } from "playwright-core";
import type { Config } from "./config.js";
import { CrawlError, toCrawlError } from "./errors.js";
import { bareHost, type Net, USER_AGENT } from "./net.js";

export type Rendered = { html: string; url: string; status: number; ms: number };
/** How often to press "load more", and how many further pages to open. */
export type Presses = { loadMore: number; nextPages: number };
/** Stands between the pages of a list that has a "next" button and no links. */
export const PAGE_BREAK = "<!--next page-->";
export interface Browser {
  render(url: string, options: Presses): Promise<Rendered>;
  close(): Promise<void>;
}

const NOT_NEEDED = new Set(["image", "media", "font"]);
const MORE =
  /^\s*(?:load|show|view|see)\s+(?:\d+\s+)?more\b|^\s*more (?:jobs|results|openings|roles)\b/i;

/** Only with paging words around it: a picture slider has a "next" button too. */
export const NEXT_BUTTON = ["button", "[role=button]", "a:not([href])"]
  .flatMap((tag) => [
    `${tag}[aria-label="Next page" i]`,
    `[class*=pagin i] ${tag}[class*=next i]`,
    `[class*=pagin i] ${tag}[aria-label^=next i]`,
  ])
  .map((selector) => `${selector}:not([disabled]):not([aria-disabled=true])`)
  .join(",");

const newPool = (launchOptions: LaunchOptions) =>
  new BrowserPool({
    browserPlugins: [new PlaywrightPlugin(chromium, { launchOptions, useIncognitoPages: true })],
    useFingerprints: false,
    maxOpenPagesPerBrowser: 3,
  });
type Pool = ReturnType<typeof newPool>;

export class LocalBrowser implements Browser {
  private proxy: Promise<Server> | null = null;
  private pool: Pool | null = null;

  constructor(
    private readonly net: Net,
    private readonly config: Config,
  ) {}

  async render(raw: string, options: Presses): Promise<Rendered> {
    const url = this.net.checkUrl(raw);
    await this.net.allow(url);
    const started = Date.now();
    const page = await this.open();
    try {
      let refused: CrawlError | null = null;
      await page.route("**/*", async (route) => {
        const problem = await this.problemWith(route, page, url);
        if (!problem) return route.continue();
        if (problem instanceof CrawlError && isMain(route, page)) refused = problem;
        return route.abort();
      });
      await page.addInitScript(noForms);
      page.on("popup", (popup) => void popup.close());
      page.on("dialog", (dialog) => void dialog.dismiss());
      const answer = await page
        .goto(url.toString(), { waitUntil: "domcontentloaded", timeout: 30_000 })
        .catch((error) => {
          throw refused ?? browserError(error);
        });
      await settle(page);
      for (let i = 0; i < options.loadMore; i += 1) if (!(await pressMore(page))) break;
      const parts = [await page.evaluate(serialize)];
      while (parts.length <= options.nextPages && (await pressNext(page)))
        parts.push(await page.evaluate(serialize));
      const at = this.net.checkUrl(page.url());
      // The browser follows redirects by itself, so the last stop is checked here.
      if (at.href !== url.href) await this.net.permit(at);
      return {
        html: parts.join(PAGE_BREAK),
        url: at.toString(),
        status: answer?.status() ?? 200,
        ms: Date.now() - started,
      };
    } catch (error) {
      throw error instanceof CrawlError ? error : browserError(error);
    } finally {
      await page.close().catch(() => {});
    }
  }

  /** Returns why a request must not leave the browser, or null. */
  private async problemWith(route: Route, page: Page, first: URL) {
    const request = route.request();
    const type = request.resourceType();
    if (NOT_NEEDED.has(type)) return "not needed";
    try {
      const url = new URL(request.url());
      if (!/^https?:$/.test(url.protocol)) return null;
      this.net.checkUrl(url);
      if (request.isNavigationRequest()) {
        // Only a form can start a navigation that is not a GET.
        if (request.method() !== "GET") return "form";
        if (isMain(route, page) && url.href !== first.href) await this.net.allow(url);
      } else if (type === "xhr" || type === "fetch") await this.net.permit(url);
      return null;
    } catch (error) {
      return toCrawlError(error);
    }
  }

  private async open(): Promise<Page> {
    this.proxy ??= startProxy(this.net);
    const { port } = (await this.proxy).address() as AddressInfo;
    const context = {
      userAgent: USER_AGENT,
      locale: "en-US",
      acceptDownloads: false,
      serviceWorkers: "block" as const,
    };
    if (this.pool) return (await this.pool.newPage({ pageOptions: context })) as Page;
    const choices: LaunchOptions[] = this.config.BROWSER_PATH
      ? [{ executablePath: this.config.BROWSER_PATH }]
      : [{ channel: "chrome" }, { channel: "msedge" }, {}];
    for (const choice of choices) {
      const pool = newPool({
        ...choice,
        headless: true,
        chromiumSandbox: true,
        proxy: { server: `http://127.0.0.1:${port}` },
        args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
      });
      try {
        const page = (await pool.newPage({ pageOptions: context })) as Page;
        this.pool = pool;
        return page;
      } catch {
        await pool.destroy();
      }
    }
    throw new CrawlError(
      "not_configured",
      "This page needs a browser, and no Chrome, Edge or Chromium could be started.",
      "Tell the user to install Chrome or set WEBCRAWLER_BROWSER_PATH.",
    );
  }

  async close(): Promise<void> {
    await this.pool?.destroy();
    const proxy = await this.proxy;
    proxy?.closeAllConnections();
    proxy?.close();
    this.pool = this.proxy = null;
  }
}

const isMain = (route: Route, page: Page) =>
  route.request().isNavigationRequest() && route.request().frame() === page.mainFrame();

function browserError(error: unknown): CrawlError {
  const message = error instanceof Error ? error.message.split("\n")[0]! : String(error);
  return /timeout/i.test(message)
    ? new CrawlError("timeout", "The page did not load in time.")
    : new CrawlError("network", `The browser could not load the page (${message.slice(0, 160)}).`);
}

/** Waits until the network is quiet, or long enough. */
const settle = (page: Page) =>
  page
    .waitForLoadState("networkidle", { timeout: 8000 })
    .catch(() => {})
    .then(() => page.waitForTimeout(300));

const wordsOf = (page: Page) => page.evaluate(() => document.body.textContent);
/**
 * After a click the network may still look quiet, so the text itself is
 * watched: it must change, then rest. A page number often changes before the rows.
 */
async function changed(page: Page, before: string | null): Promise<boolean> {
  try {
    await page.waitForFunction((old) => document.body.textContent !== old, before, {
      timeout: 6000,
    });
  } catch {
    return false;
  }
  let last = "";
  for (let rest = 0, i = 0; rest < 3 && i < 25; i += 1) {
    await page.waitForTimeout(300);
    const now = (await wordsOf(page)) ?? "";
    rest = now === last ? rest + 1 : 0;
    last = now;
  }
  return true;
}

/** Presses a "load more" button that is not part of a form. */
async function pressMore(page: Page): Promise<boolean> {
  const before = await wordsOf(page);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const button = page.locator("button, [role=button], a").filter({ hasText: MORE }).last();
  if (await button.isVisible().catch(() => false)) {
    const safe = await button.evaluate(
      (el) =>
        !el.closest("form") &&
        (el.tagName !== "A" || !/^https?:/i.test(el.getAttribute("href") ?? "")),
    );
    if (safe) {
      await button.click({ timeout: 3000 }).catch(() => {});
      return changed(page, before);
    }
  }
  // Some lists grow by scrolling alone.
  await settle(page);
  return (await wordsOf(page))!.length > before!.length;
}

/** Opens the next page of a list that has a button for it. */
async function pressNext(page: Page): Promise<boolean> {
  const before = await wordsOf(page);
  const button = page.locator(NEXT_BUTTON).last();
  if (!(await button.isVisible().catch(() => false))) return false;
  if (await button.evaluate((el) => el.closest("form") !== null)) return false;
  await button.click({ timeout: 3000 }).catch(() => {});
  return changed(page, before);
}

/** Forms do nothing. The routes block one that is sent another way. */
function noForms(): void {
  HTMLFormElement.prototype.submit = () => {};
  HTMLFormElement.prototype.requestSubmit = () => {};
  addEventListener("submit", (event) => event.preventDefault(), true);
}

/** The page as HTML, with open shadow roots written out as normal content. */
function serialize(): string {
  const roots: Array<Document | ShadowRoot> = [document];
  // The list grows while it is read, so roots inside roots are found too.
  for (const root of roots)
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) roots.push(el.shadowRoot);
  // Inner ones first, so an outer copy holds them.
  for (const root of roots.reverse()) {
    if (!("host" in root)) continue;
    const copy = document.createElement("div");
    copy.innerHTML = root.innerHTML;
    root.host.append(copy);
  }
  return document.documentElement.outerHTML;
}

/** Forwards the browser's traffic after the shared address check. */
function startProxy(net: Net): Promise<Server> {
  const server = createServer((from, to) => {
    let url: URL;
    try {
      url = net.checkUrl(from.url ?? "");
    } catch {
      to.writeHead(403).end();
      return;
    }
    const { "proxy-connection": _, ...headers } = from.headers;
    const out = request(
      url,
      { method: from.method, headers, lookup: net.lookup, agent: false },
      (answer) => {
        to.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(to);
      },
    );
    out.on("error", () => (to.headersSent ? to.destroy() : to.writeHead(502).end()));
    from.on("error", () => out.destroy());
    from.pipe(out);
  });
  server.on("connect", (from, client, head) => {
    client.on("error", () => client.destroy());
    let url: URL;
    try {
      url = net.checkUrl(`https://${from.url}`);
    } catch {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const out = connect(
      { host: bareHost(url), port: Number(url.port || 443), lookup: net.lookup },
      () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        out.write(head);
        out.pipe(client).pipe(out);
      },
    );
    out.on("error", () => client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    client.on("close", () => out.destroy());
  });
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      server.unref();
      done(server);
    });
  });
}
