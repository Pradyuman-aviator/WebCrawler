/** Tools that read many pages, fields of a page, or changes over time. */
import { z } from "zod";
import type { App } from "../app.js";
import { readContent, visibleText } from "../content.js";
import { iso } from "../db.js";
import { CrawlError, toCrawlError } from "../errors.js";
import { isQuoted } from "../evidence.js";
import { extractFields } from "../extract.js";
import { mapSite } from "../sitemap.js";
import { clip } from "../text.js";
import { changes, type Look } from "../watch.js";
import { compact, valueField } from "./jobs.js";
import { envelope, fitRows, is, nextOffset, offset, tool } from "./tool.js";

const url = z.string().describe("Full web address, starting with https://");

export const batchScrape = tool({
  name: "batch_scrape",
  description:
    "Read the start of several web pages at once. Use it to compare or pick between up to 20 URLs. Use scrape to read one page fully.",
  input: z.object({ urls: z.array(url).min(1).max(20) }),
  output: z.object({
    ...envelope,
    pages: z.array(
      z.object({
        url: z.string(),
        status: envelope.status,
        title: z.string().optional(),
        text: z.string().optional(),
        total_chars: z.int().optional(),
        message: z.string().optional(),
      }),
    ),
  }),
  readOnly: true,
  async run(app, input) {
    const urls = [...new Set(input.urls)];
    const room = Math.max(Math.floor((app.config.MAX_RESULT_CHARS - 400) / urls.length) - 200, 120);
    const pages = await Promise.all(
      urls.map(async (address) => {
        try {
          const page = await app.pages.load(address);
          const { title, markdown } = await readContent(page);
          if (!markdown) throw new CrawlError("unreadable", "The page holds no readable text.");
          return {
            url: page.finalUrl,
            status: is("ok"),
            title: clip(title, 120),
            text: clip(markdown, room),
            total_chars: markdown.length,
          };
        } catch (error) {
          const known = toCrawlError(error);
          const status =
            known.code === "needs_user" ? ("needs_user" as const) : ("failed" as const);
          return { url: address, status, message: clip(known.message, 200) };
        }
      }),
    );
    const lost = pages.filter((page) => page.status !== "ok").length;
    return {
      status: is(!lost ? "ok" : lost < pages.length ? "partial" : "failed"),
      ...(lost ? { message: `${lost} of ${pages.length} pages could not be read.` } : {}),
      next: "Call scrape with one url to read all of it.",
      pages,
    };
  },
});

export const map = tool({
  name: "map",
  description:
    "List the page addresses of one website without reading the pages. Use it to find the right page on a site you know.",
  input: z.object({
    url,
    search: z.string().default("").describe("Only addresses that contain these words."),
    limit: z.int().min(1).max(500).default(40),
    offset,
  }),
  output: z.object({
    ...envelope,
    total: z.int(),
    urls: z.array(z.string()),
    next_offset: nextOffset,
    found_in: z.array(z.string()),
  }),
  readOnly: true,
  async run(app, input) {
    const found = await mapSite(app.net, app.pages, input.url, input.search);
    const budget = app.config.MAX_RESULT_CHARS - 500;
    const { rows, next_offset } = fitRows(found.urls, input.offset, input.limit, budget);
    return {
      status: is(!rows.length ? "empty" : found.cut ? "partial" : "ok"),
      ...(found.cut ? { message: "The site is very large. Only part of it was listed." } : {}),
      next: rows.length
        ? "Call scrape with the best url."
        : "No address matches. Use other words in search, or leave it out.",
      total: found.urls.length,
      urls: rows,
      ...(next_offset ? { next_offset } : {}),
      found_in: found.from,
    };
  },
});

const crawlResult = z.object({
  ...envelope,
  crawl_id: z.string(),
  state: z.enum(["running", "done", "failed"]),
  pages_read: z.int(),
  pages_failed: z.int(),
  pages: z.array(
    z.object({
      url: z.string(),
      status: envelope.status,
      title: z.string().optional(),
      chars: z.int().optional(),
      message: z.string().optional(),
    }),
  ),
  next_offset: nextOffset,
});
function crawlState(app: App, id: string, from: number): z.input<typeof crawlResult> {
  const crawl = app.crawls.get(id);
  const all = app.crawls.pagesOf(id);
  const read = all.filter((page) => page.state === "ok").length;
  const { rows, next_offset } = fitRows(
    all.map((page) => ({
      url: page.url,
      status: page.state,
      ...(page.title ? { title: clip(page.title, 100) } : {}),
      ...(page.chars === null ? {} : { chars: page.chars }),
      ...(page.error ? { message: clip(page.error, 150) } : {}),
    })),
    from,
    50,
    app.config.MAX_RESULT_CHARS - 600,
  );
  return {
    status:
      crawl.state === "failed"
        ? "failed"
        : crawl.state === "done" && read === all.length
          ? "ok"
          : "partial",
    message: crawl.message ?? `Still reading: ${read} pages so far.`,
    next:
      crawl.state === "running"
        ? `Call crawl_status with crawl_id ${id} a little later.`
        : "Call scrape with a url from the list to read it.",
    crawl_id: id,
    state: crawl.state,
    pages_read: read,
    pages_failed: all.length - read,
    pages: rows,
    ...(next_offset ? { next_offset } : {}),
  };
}

export const crawl = tool({
  name: "crawl",
  description:
    "Read many pages of one website by following its links. Use it when the answer is spread over a site. It keeps running; ask crawl_status for progress.",
  input: z.object({
    url: url.describe("Where to start."),
    max_pages: z.int().min(1).max(500).default(20),
    max_depth: z.int().min(0).max(10).default(3).describe("How many links away from the start."),
    include: z.string().optional().describe("Only follow addresses containing this, like /docs/"),
  }),
  output: crawlResult,
  async run(app, input) {
    const id = app.crawls.start({
      url: input.url,
      maxPages: input.max_pages,
      maxDepth: input.max_depth,
      ...(input.include ? { include: input.include } : {}),
    });
    await app.crawls.wait(id, 15_000);
    return crawlState(app, id, 0);
  },
});

export const crawlStatus = tool({
  name: "crawl_status",
  description: "See how far a crawl is and which pages it has read. Use it after crawl.",
  input: z.object({ crawl_id: z.string(), offset }),
  output: crawlResult,
  readOnly: true,
  run: async (app, input) => crawlState(app, input.crawl_id, input.offset),
});

export const extract = tool({
  name: "extract",
  description:
    "Get named facts from any web page, such as price or author, each with a quote. For a job posting use extract_job instead.",
  input: z.object({
    url,
    fields: z.array(z.string().min(1).max(60)).min(1).max(20).describe('Like ["price", "author"].'),
  }),
  output: z.object({
    ...envelope,
    url: z.string(),
    fields: z.record(z.string(), valueField),
    unknown: z.array(z.string()).describe("Not found on the page. Do not guess these."),
    fetched_at: z.string(),
  }),
  readOnly: true,
  async run(app, input) {
    const page = await app.pages.load(input.url);
    const found = await extractFields(page, input.fields, app.model);
    const known = Object.entries(found).filter(([, { value }]) => value !== null);
    const missing = input.fields.filter((name) => found[name]!.value === null);
    const model = missing.length ? await app.model.state() : "ready";
    return {
      status: is(!known.length ? "unknown" : missing.length ? "partial" : "ok"),
      ...(missing.length
        ? {
            message:
              model === "ready"
                ? "The page does not clearly say the unknown ones."
                : "Unknown ones were not labelled on the page, and no local model is running to look further.",
            next: "Call scrape to read the page yourself. Do not guess.",
          }
        : {}),
      url: page.finalUrl,
      fields: Object.fromEntries(known.map(([name, value]) => [name, compact(value, true)])),
      unknown: missing,
      fetched_at: iso(page.fetchedAt),
    };
  },
});

const change = z.object({
  added: z.array(z.string()).describe("Lines that are new."),
  removed: z.array(z.string()).describe("Lines that are gone."),
});
function shown(look: Pick<Look, "now" | "before">, budget: number): z.input<typeof change> {
  if (!look.before) return { added: [], removed: [] };
  const { added, removed } = changes(look.before.text, look.now.text);
  const cut = (lines: string[]) =>
    fitRows(
      lines.map((line) => clip(line, 300)),
      0,
      100,
      budget / 2,
    ).rows;
  return { added: cut(added), removed: cut(removed) };
}

export const monitor = tool({
  name: "monitor",
  description:
    "Watch a web page for changes. Call it with a url to start watching or to check now, or without a url to see all watched pages. For a company's jobs use monitor_company.",
  input: z.object({
    url: url.optional(),
    stop: z.boolean().default(false).describe("Stop watching this url."),
  }),
  output: z.object({
    ...envelope,
    state: z.enum(["first", "same", "changed", "suspicious", "stopped"]).optional(),
    ...change.partial().shape,
    watched: z
      .array(
        z.object({
          url: z.string(),
          status: z.string(),
          checked_at: z.string().nullable(),
          changed_at: z.string().nullable(),
          message: z.string().optional(),
        }),
      )
      .optional(),
  }),
  async run(app, input) {
    if (!input.url) {
      const rows = app.watch.watched().map((source) => {
        const [last, older] = app.watch.saved(source.url);
        return {
          url: source.url,
          status: source.health,
          checked_at: source.last_attempt_at ? iso(source.last_attempt_at) : null,
          changed_at: older ? iso(last!.at) : null,
          ...(source.last_error ? { message: clip(source.last_error, 150) } : {}),
        };
      });
      const { rows: watched } = fitRows(rows, 0, 100, app.config.MAX_RESULT_CHARS - 300);
      return rows.length
        ? { status: is("ok"), next: "Call diff with a url to see what changed.", watched }
        : { status: is("empty"), message: "No page is watched.", next: "Call monitor with a url." };
    }
    if (input.stop)
      return app.watch.stop(input.url)
        ? {
            status: is("ok"),
            state: "stopped" as const,
            message: "This page is no longer watched.",
          }
        : { status: is("empty"), message: "This page was not watched." };
    const look = await app.watch.look(app.watch.add(input.url, true));
    const auto = app.config.SCHEDULER
      ? "It is checked by itself from now on."
      : "Call monitor again to check it; automatic checks are off.";
    return {
      status: is(look.state === "suspicious" ? "suspicious" : "ok"),
      state: look.state,
      message:
        look.state === "first"
          ? `Saved a first copy. ${auto}`
          : look.state === "same"
            ? `Nothing changed since ${iso(look.before!.at)}.`
            : look.state === "changed"
              ? `Changed since ${iso(look.before!.at)}.`
              : "Most of the page's text is missing now. It may be broken; do not report this as a change yet.",
      ...(look.state === "changed" ? shown(look, app.config.MAX_RESULT_CHARS - 600) : {}),
    };
  },
});

export const diff = tool({
  name: "diff",
  description:
    "Show what changed on a web page between now and the last saved copy. The first call only saves a copy.",
  input: z.object({ url }),
  output: z.object({
    ...envelope,
    ...change.shape,
    before: z.string().nullable().describe("When the older copy was saved."),
    after: z.string(),
  }),
  async run(app, input) {
    const source = app.watch.add(input.url, false);
    const look = await app.watch.look(source);
    // Nothing new right now: show the last change that was saved.
    const [last, older] = app.watch.saved(source.url);
    const pair = look.state === "same" && older ? { now: last!, before: older } : { ...look };
    const lines =
      look.state === "suspicious" ? null : shown(pair, app.config.MAX_RESULT_CHARS - 500);
    const base = {
      added: lines?.added ?? [],
      removed: lines?.removed ?? [],
      before: pair.before ? iso(pair.before.at) : null,
      after: iso(pair.now.at),
    };
    if (look.state === "suspicious")
      return {
        status: is("suspicious"),
        message: "Most of the page's text is missing now. It may be broken.",
        next: "Check again later before calling this a change.",
        ...base,
      };
    if (!pair.before)
      return {
        status: is("empty"),
        message: "This is the first saved copy, so there is nothing to compare yet.",
        next: "Call diff again later.",
        ...base,
      };
    if (look.state === "same" && !older)
      return { status: is("empty"), message: "Nothing changed since the saved copy.", ...base };
    return {
      status: is("ok"),
      message:
        look.state === "same"
          ? "Nothing changed just now. This is the last change."
          : "The page changed.",
      ...base,
    };
  },
});

export const verify = tool({
  name: "verify",
  description:
    "Check that words really appear on a web page. Use it before telling the user something you are not sure a page says.",
  input: z.object({
    url,
    quotes: z.array(z.string().min(2)).min(1).max(20).describe("Exact words to look for."),
  }),
  output: z.object({
    ...envelope,
    url: z.string(),
    results: z.array(z.object({ quote: z.string(), found: z.boolean() })),
    checked_at: z.string(),
  }),
  readOnly: true,
  async run(app, input) {
    const page = await app.pages.load(input.url);
    const title = page.body.match(/<title[^>]*>([^<]*)/i)?.[1] ?? "";
    const text = /html/i.test(page.type) ? `${title}\n${visibleText(page.body)}` : page.body;
    const results = input.quotes.map((quote) => ({
      quote: clip(quote, 200),
      found: isQuoted(quote, text),
    }));
    const missing = results.filter(({ found }) => !found).length;
    return {
      status: is(missing ? (missing < results.length ? "partial" : "empty") : "ok"),
      message: missing
        ? `${missing} of ${results.length} are not on the page.`
        : "All of it is on the page.",
      ...(missing ? { next: "Do not state the missing ones as facts from this page." } : {}),
      url: page.finalUrl,
      results,
      checked_at: iso(page.fetchedAt),
    };
  },
});
