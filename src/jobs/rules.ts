/**
 * Extraction rules for job lists without a known feed. A rule names where the
 * titles are; the rest is found around each title. Everything a rule returns
 * is copied from the page.
 */
import * as cheerio from "cheerio";
import { z } from "zod";
import { NEXT_BUTTON, PAGE_BREAK } from "../browser.js";
import { safeUrl, visibleText } from "../content.js";
import type { Page } from "../pages.js";
import { flat, htmlToText, oneLine, toIsoDate } from "../text.js";
import { canonicalUrl } from "./address.js";
import { countriesIn, isRemote } from "./places.js";
import type { RawJob } from "./types.js";

export const Rules = z.discriminatedUnion("kind", [
  /** Titles in the HTML. */
  z.object({ kind: z.literal("html"), title: z.string(), location: z.string().optional() }),
  /** A list inside JSON that the page carries for its own scripts. */
  z.object({
    kind: z.literal("data"),
    path: z.string(),
    title: z.string(),
    location: z.string().optional(),
    link: z.string().optional(),
    /** The page's own link shape, with {} where `link` goes. */
    shape: z.string().optional(),
    description: z.string().optional(),
    posted: z.string().optional(),
  }),
]);
export type Rules = z.infer<typeof Rules>;

const ROLE =
  /\b(engineer(?:ing)?|developer|programmer|architect|designer|manager|management|analyst|scientist|researcher|intern(?:ship)?s?|trainee|apprentice|fresher|graduate|lead|consultant|specialist|executive|associate|officer|director|head|vp|president|chief|recruiter|writer|editor|administrator|coordinator|accountant|representative|technician|assistant|counsel|lawyer|nurse|teacher|tutor|instructor|professor|operator|driver|advisor|strategist|partner|tester|sdet|sde|devops|sre|marketer|producer|artist|animator|supervisor|agent|clerk|buyer|planner|cook|chef|cashier|evangelist|advocate|controller|auditor|generalist|fellow|expert|sales|marketing|support|operations|finance|hr)\b/i;
const NOT_TITLE =
  /^(?:our|we|why|how|what|meet|join|about|view|see|apply|learn|read|all|browse|explore|search|filter|life|more|sign|log|get)\b|[.!?:]$|\b(?:policy|cookie|privacy|terms)\b/i;
export function looksLikeTitle(text: string): boolean {
  const words = text.split(/\s+/).length;
  return (
    text.length >= 4 &&
    text.length <= 110 &&
    words <= 14 &&
    ROLE.test(text) &&
    !NOT_TITLE.test(text)
  );
}

type $ = cheerio.CheerioAPI;
type El = ReturnType<$>[0] & { name: string; attribs: Record<string, string> };

/** Rules are tried many times on one page, so its tree is built once. */
const trees = new WeakMap<object, $>();
function domOf(page: Page): $ {
  const tree = trees.get(page) ?? cheerio.load(page.body);
  trees.set(page, tree);
  return tree;
}

const NEVER_TITLE =
  "script,style,noscript,template,svg,option,select,nav,footer,input,textarea,label";
/** The site's own header is not a list. A header inside a job's card may be. */
const inFrame = ($: $, el: El) => {
  if ($(el).closest(NEVER_TITLE).length) return true;
  const header = $(el).closest("header");
  return header.length > 0 && !header.closest("article,li,section,main,a").length;
};
/** An element's own words, without those of nested elements. */
const ownText = ($: $, el: El) =>
  oneLine(
    $(el)
      .contents()
      .toArray()
      .filter((node) => node.type === "text")
      .map((node) => $(node).text())
      .join(" "),
  );
function textElements($: $, scope?: El): El[] {
  const all = (scope ? $(scope).find("*").addBack() : $("body *")).toArray() as unknown as El[];
  return all.filter((el) => ownText($, el) && !inFrame($, el));
}

/** "h3.job-title", keeping the class names that look written by a person. */
function signature(el: El): string {
  const classes = (el.attribs?.class ?? "")
    .split(/\s+/)
    .filter((name) => /^[a-z_][\w-]*$/i.test(name) && !/\d{3,}/.test(name))
    .slice(0, 3);
  return [el.name, ...classes].join(".");
}
function selectorsFor(el: El): string[] {
  const own = signature(el);
  const parent = el.parent as unknown as El | null;
  if (!parent?.name || parent.name === "body") return [own];
  const outer = parent.parent as unknown as El | null;
  const near = `${signature(parent)} > ${own}`;
  return outer?.name && outer.name !== "body"
    ? [own, near, `${signature(outer)} > ${near}`]
    : [own, near];
}

/** The largest box around a title that holds no other title. */
function boxOf($: $, title: El, titles: Set<unknown>): El {
  let box = title;
  for (
    let up = title.parent as unknown as El | null;
    up?.name && up.name !== "body";
    up = up.parent as unknown as El | null
  ) {
    const count = $(up)
      .find("*")
      .toArray()
      .filter((el) => titles.has(el)).length;
    if (count > 1) break;
    box = up;
  }
  return box;
}

function linkFor($: $, title: El, box: El, base: string): string | null {
  const usable = (el: unknown) => {
    const href = $(el as never).attr("href") ?? "";
    if (!href || /^(#(?![!/])|mailto:|tel:|javascript:)/i.test(href)) return null;
    const url = safeUrl(href, base);
    return url && /^https?:$/.test(url.protocol) && canonicalUrl(url.href) !== canonicalUrl(base)
      ? url.toString()
      : null;
  };
  const around = usable($(title).closest("a[href]")[0]);
  if (around) return around;
  const inside = $(box).find("a[href]").toArray();
  const best =
    inside.find(
      (el) => usable(el) && /job|career|position|opening|role|vacanc/i.test($(el).attr("href")!),
    ) ?? inside.find(usable);
  return best ? usable(best) : null;
}

export function applyRules(page: Page, rules: Rules): RawJob[] {
  const jobs = rules.kind === "html" ? fromHtml(page, rules) : fromData(page, rules);
  const seen = new Set<string>();
  return jobs.filter((job) => {
    const key = `${job.url}|${job.jobId}`;
    return !seen.has(key) && seen.add(key);
  });
}

const job = (page: Page, at: { title: string; location: string; link: string | null }): RawJob => ({
  // Without a link of its own, the title and place are the job's identity.
  jobId: at.link ? null : flat(`${at.title} ${at.location}`).replace(/[^\p{L}\p{N}]+/gu, "-"),
  company: null,
  title: at.title,
  location: at.location,
  url: at.link ?? page.finalUrl,
  applyUrl: at.link ?? page.finalUrl,
  description: null,
  postedAt: null,
  deadlineAt: null,
  requisition: null,
  updatedToken: null,
  extra: at.link ? {} : { linked: false },
});

function fromHtml(page: Page, rules: Extract<Rules, { kind: "html" }>): RawJob[] {
  const $ = domOf(page);
  const found = ($(rules.title).toArray() as unknown as El[]).filter((el) => !inFrame($, el));
  const titles = new Set<unknown>(found);
  return found.flatMap((el) => {
    const title = ownText($, el);
    if (title.length < 3 || title.length > 160) return [];
    const box = boxOf($, el, titles);
    const place = rules.location ? $(box).find(rules.location).first() : null;
    const location = place?.length ? oneLine(place.text()).replace(/^locations?\s*:?\s*/i, "") : "";
    return [job(page, { title, location, link: linkFor($, el, box, page.finalUrl) })];
  });
}

/** JSON that the page carries: data scripts and "window.X = {...}" lines. */
function dataIn(html: string): unknown[] {
  const $ = cheerio.load(html);
  const found: unknown[] = [];
  $("script:not([src])").each((_, el) => {
    const source = $(el).text().trim();
    if (source.length < 40 || /ld\+json/.test($(el).attr("type") ?? "")) return;
    const start = /^[[{]/.test(source) ? 0 : source.search(/=\s*[[{]/);
    if (start < 0) return;
    const text = source.slice(start).replace(/^=\s*/, "");
    for (const end of [text.length, text.lastIndexOf("}") + 1, text.lastIndexOf("]") + 1])
      try {
        found.push(JSON.parse(text.slice(0, end).replace(/;\s*$/, "")));
        return;
      } catch {
        // Not plain JSON up to here.
      }
  });
  return found;
}
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const at = (value: unknown, path: string): unknown =>
  path === ""
    ? value
    : path
        .split(".")
        .reduce<unknown>((from, key) => (from as Record<string, unknown> | null)?.[key], value);
const words = (value: unknown): string => {
  if (typeof value === "string" || typeof value === "number") return oneLine(String(value));
  if (Array.isArray(value)) return [...new Set(value.map(words).filter(Boolean))].join("; ");
  return isObject(value) ? words(value.name ?? value.title ?? value.label ?? value.city ?? "") : "";
};

function fromData(page: Page, rules: Extract<Rules, { kind: "data" }>): RawJob[] {
  for (const data of dataIn(page.body)) {
    const rows = at(data, rules.path);
    if (!Array.isArray(rows)) continue;
    return rows.filter(isObject).flatMap((row) => {
      const title = words(at(row, rules.title));
      if (!title) return [];
      const id = rules.link ? words(at(row, rules.link)) : "";
      const link = id
        ? rules.shape
          ? rules.shape.replace("{}", encodeURI(id))
          : (safeUrl(id, page.finalUrl)?.toString() ?? null)
        : null;
      const text = rules.description ? at(row, rules.description) : null;
      return [
        {
          ...job(page, {
            title,
            location: rules.location ? words(at(row, rules.location)) : "",
            link,
          }),
          description: typeof text === "string" && text.length > 80 ? htmlToText(text) : null,
          postedAt: rules.posted ? toIsoDate(at(row, rules.posted)) : null,
        },
      ];
    });
  }
  return [];
}

export type Proposal = { rules: Rules; jobs: RawJob[]; score: number };

/** Rule candidates for a page, best first. Pure code: no model is involved. */
export function proposeRules(page: Page): Proposal[] {
  const options = [...dataRules(page), ...htmlRules(page, looksLikeTitle)];
  return options
    .map((rules) => {
      const jobs = applyRules(page, rules);
      return { rules, jobs, score: rate(page, jobs, rules) };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || vagueness(a.rules) - vagueness(b.rules));
}

/** On a tie a named element beats a bare tag, and a short path a long one. */
const vagueness = (rules: Rules) =>
  rules.kind === "data" ? 0 : (rules.title.includes(".") ? 0 : 1000) + rules.title.length;

const JOB_LINK =
  /job|career|position|opening|role|vacanc|apply|hiring|requisition|posting|opportunit/i;
const LIST_PAGE =
  /open (?:positions?|roles?|jobs)|openings|vacancies|current (?:jobs|opportunities)|job (?:listings?|opportunities)/i;

function rate(page: Page, jobs: RawJob[], rules: Rules): number {
  if (!jobs.length) return 0;
  const good = jobs.filter((item) => looksLikeTitle(item.title)).length / jobs.length;
  const linked = jobs.filter((item) => item.extra.linked !== false);
  const own = linked.filter(
    (item) => JOB_LINK.test(item.url) && !/\/(?:blog|news|team|people|author)s?\//i.test(item.url),
  );
  const distinct = new Set(own.map((item) => item.url)).size;
  if (good < 0.5) return 0;
  if (distinct >= Math.max(1, jobs.length * 0.7)) return jobs.length * good + distinct;
  // Titles without links may be the staff, so the page must speak of openings.
  const text = visibleText(page.body);
  const asksToApply = (text.match(/\bapply\b/gi)?.length ?? 0) >= Math.min(jobs.length, 3);
  const speaks = LIST_PAGE.test(text) && asksToApply;
  return jobs.length >= 2 && (speaks || areButtons(page, rules)) ? jobs.length * good * 0.5 : 0;
}

/** Role titles that are buttons on a careers page open a posting in place. */
function areButtons(page: Page, rules: Rules): boolean {
  if (rules.kind !== "html" || !/career|job/i.test(new URL(page.finalUrl).pathname)) return false;
  const $ = domOf(page);
  const titles = $(rules.title).toArray();
  return titles.filter((el) => $(el).closest("button").length).length >= titles.length * 0.9;
}

/** Selectors for repeated elements whose own text passes `isTitle`. */
export function htmlRules(page: Page, isTitle: (text: string) => boolean): Rules[] {
  const $ = domOf(page);
  const counts = new Map<string, number>();
  for (const el of textElements($))
    if (isTitle(ownText($, el)))
      for (const selector of selectorsFor(el))
        counts.set(selector, (counts.get(selector) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([title]) => {
      const location = placeSelector($, title);
      return { kind: "html" as const, title, ...(location ? { location } : {}) };
    });
}

const isPlace = (text: string) =>
  text.length < 120 && (countriesIn(text).size > 0 || isRemote(text)) && !ROLE.test(text);
/** The element that most often holds a place name next to the titles. */
function placeSelector($: $, title: string): string | null {
  const found = $(title).toArray().slice(0, 40) as unknown as El[];
  const titles = new Set<unknown>($(title).toArray());
  const counts = new Map<string, number>();
  for (const el of found) {
    const box = boxOf($, el, titles);
    const seen = new Set<string>();
    for (const item of textElements($, box)) {
      if (item === el) continue;
      const text = ownText($, item);
      const named = /location|city|place/i.test(item.attribs?.class ?? "");
      if (!isPlace(text) && !(named && text.length < 80)) continue;
      const selector = signature(item);
      // Only useful when it is the first such element in the box.
      if ($(box).find(selector)[0] === (item as never)) seen.add(selector);
    }
    for (const selector of seen) counts.set(selector, (counts.get(selector) ?? 0) + 1);
  }
  const best = [...counts].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= found.length * 0.5 ? best[0] : null;
}

const TITLE_KEYS = [
  "title",
  "jobTitle",
  "job_title",
  "position",
  "role",
  "name",
  "text",
  "designation",
];
function dataRules(page: Page): Rules[] {
  const found: Rules[] = [];
  const hrefs = [...page.body.matchAll(/href="([^"#]+)"/g)].map((match) => match[1]!);
  const walk = (value: unknown, path: string, depth: number) => {
    if (depth > 10 || found.length > 10) return;
    if (Array.isArray(value)) {
      const rows = value.filter(isObject);
      const title = TITLE_KEYS.find(
        (key) =>
          rows.length > 0 &&
          rows.filter((row) => looksLikeTitle(words(row[key]))).length >= rows.length * 0.5,
      );
      if (title) found.push(describe(rows, path, title, hrefs, page.finalUrl));
    }
    if (typeof value === "object" && value !== null)
      for (const [key, next] of Object.entries(value))
        if (typeof next === "object" && !key.includes("."))
          walk(next, path ? `${path}.${key}` : key, depth + 1);
  };
  for (const data of dataIn(page.body)) walk(data, "", 0);
  return found;
}

function describe(
  rows: Record<string, unknown>[],
  path: string,
  title: string,
  hrefs: string[],
  base: string,
): Rules {
  const keys = Object.keys(rows[0]!);
  const key = (
    name: RegExp,
    test: (value: unknown) => boolean = (value) => Boolean(words(value)),
  ) =>
    keys.find(
      (item) =>
        name.test(item) && rows.filter((row) => test(row[item])).length >= rows.length * 0.5,
    );
  const location = key(/location|city|place/i);
  const description = key(
    /description|content|body/i,
    (value) => typeof value === "string" && value.length > 80,
  );
  const posted = key(/^(?:posted|published|created|date)/i, (value) => toIsoDate(value) !== null);
  const rule = {
    kind: "data" as const,
    path,
    title,
    ...(location ? { location } : {}),
    ...(description ? { description } : {}),
    ...(posted ? { posted } : {}),
  };
  const link = key(
    /url|link|href/i,
    (value) => typeof value === "string" && /^(https?:\/\/|\/)/.test(value) && /\w/.test(value),
  );
  if (link) return { ...rule, link };
  // An id counts as a link only when the page itself links to it.
  for (const name of keys.filter((item) => /^(?:id|slug|.*(?:id|slug|code))$/i.test(item)))
    for (const row of rows.slice(0, 5)) {
      const id = words(row[name]);
      const href =
        id.length > 1 ? hrefs.find((item) => item.split(/[/?=&]/).includes(id)) : undefined;
      if (href)
        return { ...rule, link: name, shape: new URL(href, base).toString().replace(id, "{}") };
    }
  return rule;
}

/** "48 open positions": what the page itself says it lists. */
export function statedTotal(text: string): number | null {
  const found = [
    ...text.matchAll(
      /\b(\d{1,4})\s+(?:(?:open|current|available|active|total)\s+)?(?:jobs?|positions?|openings?|roles?|vacanc(?:y|ies)|opportunit(?:y|ies))\b/gi,
    ),
  ];
  return found.length ? Math.max(...found.map((match) => Number(match[1]))) : null;
}

/** The address of the next page of a list, when the page links to it. */
export function nextPage(page: Page): string | null {
  const $ = domOf(page);
  const link = $("a[rel~=next],a[aria-label*=next i],a.next,.next > a").first();
  const byText = $("a[href]")
    .filter((_, el) => /^(?:next(?: page)?|older|[›»→])\s*[›»→]?$/i.test(oneLine($(el).text())))
    .first();
  const href = (link.length ? link : byText).attr("href");
  if (!href || href.startsWith("#")) return null;
  const url = safeUrl(href, page.finalUrl);
  return url && url.origin === new URL(page.finalUrl).origin && url.href !== page.finalUrl
    ? url.href
    : null;
}
export const hasMoreButton = (html: string) =>
  /<(?:button|a)\b[^>]*>(?:\s|<[^>]+>)*(?:load|show|view|see)\s+(?:\d+\s+)?more\b/i.test(html);

/** A list that goes on behind a button. Only the last page read counts. */
export const hasNextButton = (html: string) =>
  cheerio.load(html.split(PAGE_BREAK).at(-1)!)(NEXT_BUTTON).length > 0;

/** Postings of one site share a folder, as in "/openings/123". Menus do not. */
function shareFolder(jobs: RawJob[]): boolean {
  const folders = new Map<string, number>();
  const linked = jobs.filter((item) => item.extra.linked !== false);
  for (const { url } of linked) {
    const { host, pathname } = new URL(url);
    const folder = host + pathname.replace(/[^/]+\/?$/, "");
    if (/\w\/\w/.test(folder)) folders.set(folder, (folders.get(folder) ?? 0) + 1);
  }
  return Math.max(0, ...folders.values()) >= jobs.length * 0.7;
}

/** Repeated text on the page, for a model to say which group holds the titles. */
export function textGroups(page: Page): Array<{ rules: Rules; samples: string[] }> {
  return htmlRules(page, (text) => text.length >= 4 && text.length <= 110 && /\p{L}{3}/u.test(text))
    .map((rules) => ({ rules, jobs: applyRules(page, rules) }))
    .filter(({ jobs }) => jobs.length >= 2 && shareFolder(jobs))
    .map(({ rules, jobs }) => ({ rules, samples: jobs.slice(0, 5).map((item) => item.title) }));
}
