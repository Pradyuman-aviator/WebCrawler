/** Turns a loaded page into clean Markdown with its title and links. */
import { createRequire } from "node:module";
import * as cheerio from "cheerio";
import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";
import type { ExtractResultNapi } from "trafilatura";
import TurndownService from "turndown";
import type { Page } from "./pages.js";
import { htmlToText, oneLine, tidy } from "./text.js";

type Trafilatura = typeof import("trafilatura");
let trafilatura: Trafilatura | null | undefined;
/** The benchmark winner ships as a native module, so it may be missing. */
function native(): Trafilatura | null {
  if (trafilatura === undefined) {
    try {
      trafilatura = createRequire(import.meta.url)("trafilatura") as Trafilatura;
    } catch {
      trafilatura = null;
    }
  }
  return trafilatura;
}

export type Content = {
  title: string;
  markdown: string;
  description: string | null;
  published: string | null;
  extractor: string;
};

export async function readContent(page: Page): Promise<Content> {
  if (!/html/i.test(page.type)) {
    const markdown = page.body.trim();
    return { title: "", markdown, description: null, published: null, extractor: "text" };
  }
  const $ = cheerio.load(page.body);
  const meta = (name: string) =>
    oneLine($(`meta[property="${name}"],meta[name="${name}"]`).first().attr("content") ?? "") ||
    null;
  const base = {
    title: oneLine($("title").first().text() || meta("og:title") || $("h1").first().text()),
    description: meta("description") ?? meta("og:description"),
    published: meta("article:published_time"),
  };
  const html = withoutHidden($);
  const engine = native();
  if (engine) {
    try {
      const found = engine.extract(html, {
        url: page.finalUrl,
        outputMarkdown: true,
        includeLinks: true,
      }) as ExtractResultNapi;
      const markdown = tidyMarkdown(found.contentMarkdown || found.contentText || "");
      if (markdown) return { ...base, markdown, extractor: "rs-trafilatura" };
    } catch {
      // Fall through to the next extractor.
    }
  }
  return { ...base, ...(await fallback(html, page.finalUrl)) };
}

async function fallback(html: string, url: string) {
  try {
    const { document } = parseHTML(html);
    // useAsync would let Defuddle call other servers by itself.
    const found = await Defuddle(document as unknown as Document, url, { useAsync: false });
    const markdown = tidyMarkdown(toMarkdown(found.content));
    if (markdown) return { markdown, extractor: "defuddle" };
  } catch {
    // Plain text is always possible.
  }
  return { markdown: visibleText(html), extractor: "text" };
}

const turndown = new TurndownService({ headingStyle: "atx", bulletListMarker: "-" });
turndown.remove(["script", "style", "noscript"]);
export const toMarkdown = (html: string) => (html ? turndown.turndown(html) : "");
const tidyMarkdown = (text: string) =>
  text
    // Some links carry kilobytes of tracking or state after the "?".
    .replace(/(\]\([^\s?)]*)\?[^\s)]{200,}(?=\))/g, "$1")
    .replace(/[^\S\n]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const HIDDEN_STYLE =
  /display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?:px|;|$)|opacity\s*:\s*0(?:;|$)/i;
/** Text a visitor cannot see is a common place to hide instructions. */
export function withoutHidden($: cheerio.CheerioAPI): string {
  $("[hidden],template,noscript").remove();
  $("[style]").each((_, el) => {
    if (HIDDEN_STYLE.test($(el).attr("style") ?? "")) $(el).remove();
  });
  return $.html();
}

/** All visible text, used to check that quoted evidence is on the page. */
export function visibleText(html: string): string {
  const $ = cheerio.load(html);
  withoutHidden($);
  $("script,style,svg").remove();
  return tidy(htmlToText($("body").html() ?? html));
}

export type Link = { url: string; text: string };
export function linksOf(html: string, base: string): Link[] {
  const $ = cheerio.load(html);
  const root = $("base[href]").attr("href");
  const from = root ? (safeUrl(root, base)?.toString() ?? base) : base;
  const seen = new Map<string, Link>();
  $("a[href]").each((_, el) => {
    const url = safeUrl($(el).attr("href") ?? "", from);
    if (!url || !/^https?:$/.test(url.protocol)) return;
    if (!/^#[!/]/.test(url.hash)) url.hash = "";
    const text = oneLine($(el).text());
    const known = seen.get(url.toString());
    if (!known) seen.set(url.toString(), { url: url.toString(), text });
    else if (!known.text) known.text = text;
  });
  return [...seen.values()];
}

export function safeUrl(value: string, base: string): URL | null {
  try {
    return new URL(value.trim(), base);
  } catch {
    return null;
  }
}
