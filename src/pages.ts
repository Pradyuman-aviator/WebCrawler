/** Loads pages: a recent copy, then plain HTTP, then a browser when needed. */

import { gunzipSync, gzipSync } from "node:zlib";
import * as cheerio from "cheerio";
import { Parser } from "htmlparser2";
import { findWall } from "./access.js";
import type { Browser, Presses } from "./browser.js";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { CrawlError } from "./errors.js";
import type { Net } from "./net.js";

export type Page = {
  url: string;
  finalUrl: string;
  status: number;
  type: string;
  body: string;
  via: "http" | "browser";
  fetchedAt: number;
  ms: number;
  /** True when the site confirmed that nothing changed. */
  unchanged: boolean;
};
export type LoadOptions = {
  render?: "auto" | "never" | "always";
  /** Accept a saved copy up to this old. */
  maxAgeMs?: number;
  /** Press "load more" up to this many times in the browser. */
  loadMore?: number;
  /** Open up to this many further pages with the list's "next" button. */
  nextPages?: number;
};

type Row = {
  final_url: string;
  status: number;
  type: string;
  body: Buffer;
  etag: string | null;
  modified: string | null;
  via: "http" | "browser";
  fetched_at: number;
  ms: number;
};

export const RECENT = 10 * 60_000;
const isHtml = (type: string, body: string) =>
  /html/i.test(type) || (!type && /^\s*<(!doctype|html|head|body)/i.test(body));
const isText = (type: string) =>
  !type || /^(text\/|application\/([\w.-]+\+)?(json|xml)\b)/i.test(type) || /html/i.test(type);

export class Pages {
  constructor(
    private readonly db: Db,
    private readonly net: Net,
    private readonly browser: Browser,
    private readonly config: Config,
  ) {}

  async load(raw: string, options: LoadOptions = {}): Promise<Page> {
    const url = normalizeUrl(this.net.checkUrl(raw));
    const mode = this.config.BROWSER === "off" ? "never" : (options.render ?? "auto");
    const saved = this.db.prepare("SELECT * FROM pages WHERE url=?").get(url) as Row | undefined;
    const presses = { loadMore: options.loadMore ?? 0, nextPages: options.nextPages ?? 0 };
    const pressed = presses.loadMore + presses.nextPages > 0;
    const usable = saved && !pressed && (mode === "always" ? saved.via === "browser" : true);
    if (usable && Date.now() - saved.fetched_at < (options.maxAgeMs ?? RECENT))
      return fromRow(url, saved, false);

    if (mode === "always") return this.render(url, presses);
    // Rendered pages have no validators, so only plain copies are revalidated.
    const plain = saved?.via === "http" ? saved : undefined;
    const got = await this.net.get(url, { etag: plain?.etag, modified: plain?.modified });
    if (got.status === 304 && plain) {
      const now = Date.now();
      this.db.prepare("UPDATE pages SET fetched_at=?, ms=? WHERE url=?").run(now, got.ms, url);
      return fromRow(url, { ...plain, fetched_at: now, ms: got.ms }, true);
    }
    failOnStatus(got.status, got.body, got.url);
    if (!isText(got.type))
      throw new CrawlError(
        "unsupported_type",
        `This address returns ${got.type.split(";")[0]}, not a web page.`,
      );
    const html = isHtml(got.type, got.body);
    if (html) failOnDepth(got.body);
    if (html && mode === "auto" && needsBrowser(got.body)) {
      try {
        return await this.render(url, presses);
      } catch (error) {
        // Without a browser the plain copy is still worth returning.
        if (!(error instanceof CrawlError) || error.code !== "not_configured") throw error;
      }
    }
    if (html) failOnWall(got.status, got.body, got.url);
    return this.save(url, {
      final_url: got.url,
      status: got.status,
      type: html ? "text/html" : got.type,
      body: gzipSync(got.body),
      etag: got.etag,
      modified: got.modified,
      via: "http",
      fetched_at: Date.now(),
      ms: got.ms,
    });
  }

  private async render(url: string, presses: Presses): Promise<Page> {
    const shown = await this.browser.render(url, presses);
    failOnDepth(shown.html);
    failOnStatus(shown.status, shown.html, shown.url);
    failOnWall(shown.status, shown.html, shown.url);
    return this.save(url, {
      final_url: shown.url,
      status: shown.status,
      type: "text/html",
      body: gzipSync(shown.html),
      etag: null,
      modified: null,
      via: "browser",
      fetched_at: Date.now(),
      ms: shown.ms,
    });
  }

  private save(url: string, row: Row): Page {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO pages(url,final_url,status,type,body,etag,modified,via,fetched_at,ms)
         VALUES (@url,@final_url,@status,@type,@body,@etag,@modified,@via,@fetched_at,@ms)`,
      )
      .run({ url, ...row });
    // Saved copies are a cache: old ones go.
    this.db
      .prepare(
        "DELETE FROM pages WHERE url IN (SELECT url FROM pages ORDER BY fetched_at DESC LIMIT -1 OFFSET 3000)",
      )
      .run();
    return fromRow(url, row, false);
  }
}

const fromRow = (url: string, row: Row, unchanged: boolean): Page => ({
  url,
  finalUrl: row.final_url,
  status: row.status,
  type: row.type,
  body: gunzipSync(row.body).toString(),
  via: row.via,
  fetchedAt: row.fetched_at,
  ms: row.ms,
  unchanged,
});

/** Drops the fragment, except the #/ and #! kind that name a page. */
export function normalizeUrl(url: URL): string {
  const copy = new URL(url);
  if (!/^#[!/]/.test(copy.hash)) copy.hash = "";
  return copy.toString();
}

/**
 * Chrome's parser stops at this depth too. The libraries that read pages take
 * minutes, or run out of stack, on a page made to nest far deeper.
 */
const MAX_DEPTH = 512;
function failOnDepth(html: string): void {
  let depth = 0;
  const parser = new Parser({
    onopentag() {
      depth += 1;
      if (depth > MAX_DEPTH)
        throw new CrawlError("unreadable", "The page nests its elements too deeply to be read.");
    },
    onclosetag() {
      depth -= 1;
    },
  });
  parser.end(html);
}

function failOnWall(status: number, html: string, url: string): void {
  const wall = findWall(status, html, url);
  if (!wall) return;
  throw new CrawlError(
    "needs_user",
    wall.kind === "captcha"
      ? `The site shows a human check ("${wall.evidence}").`
      : `The site asks for a sign-in ("${wall.evidence}").`,
  );
}

function failOnStatus(status: number, html: string, url: string): void {
  if (status < 400) return;
  failOnWall(status, html, url);
  if (status === 404 || status === 410)
    throw new CrawlError("not_found", `The page answered ${status}.`);
  if (status === 403) throw new CrawlError("forbidden", "The site answered 403 (access refused).");
  throw new CrawlError("http_error", `The site answered ${status}.`);
}

/** Pages that only start an app: scripts, an empty root, hardly any words. */
export function needsBrowser(html: string): boolean {
  const $ = cheerio.load(html);
  const scripts = $("script[src],script[type=module]").length;
  const asks = /enable javascript|requires javascript|javascript is (?:disabled|required)/i.test(
    $("noscript").text() + $("body").text().slice(0, 2000),
  );
  $("script,style,noscript,template,svg").remove();
  const words =
    $("body")
      .text()
      .match(/[\p{L}\p{N}]{2,}/gu)?.length ?? 0;
  if (words < 25 && scripts > 0) return true;
  const root = $("#root,#app,#__next,#__nuxt,app-root,[data-reactroot]").first();
  const empty = root.length > 0 && root.text().trim().length < 60;
  return (empty && words < 120) || (asks && words < 80);
}
