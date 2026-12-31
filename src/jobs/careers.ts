/** Finds the page where an employer lists its openings. */
import * as cheerio from "cheerio";
import type { App } from "../app.js";
import { type Link, linksOf, visibleText } from "../content.js";
import { CrawlError, toCrawlError } from "../errors.js";
import type { Page } from "../pages.js";
import { canSearch, searchWeb } from "../search.js";
import { companyKey, flat } from "../text.js";
import { readJobAddress } from "./address.js";
import { findBoard } from "./site.js";
import type { Source } from "./store.js";

export type CareerPage = {
  url: string;
  company: string;
  /** How sure it is that this page belongs to the company. */
  confidence: "verified" | "likely" | "guess";
  evidence: string;
  source: Source;
};

const OPENINGS =
  /\b(?:(?:view|see|browse|explore|search|all|open|current|our|find)\s+(?:\w+\s+){0,3}(?:jobs|roles|openings|positions|opportunities|vacancies)|job (?:openings|search|listings)|openings|vacancies|open roles)\b/i;
const CAREERS =
  /\b(careers?|jobs|join (?:us|our team|the team)|work (?:with|at|for) (?:us|\w+)|we(?:'|’)?re hiring|hiring)\b/i;
const PATH = /\/(careers?|jobs?|join-?us|work-with-us|openings|hiring|vacancies)(?:[/?#.]|$)/i;

/** Links that may lead to the openings, best first. */
export function careerLinks(page: Page): Link[] {
  const site = siteOf(page.finalUrl);
  const score = (link: Link) => {
    const board = readJobAddress(link.url).board;
    if (board) return readJobAddress(link.url).jobId ? 0 : 6;
    const near = siteOf(link.url) === site;
    const words = link.text.length < 60 ? link.text : "";
    const points =
      (OPENINGS.test(words) ? 3 : CAREERS.test(words) ? 2 : 0) + (PATH.test(link.url) ? 2 : 0);
    // Another site counts when it is named for jobs or the link says "open positions".
    const meant = /career|jobs/i.test(new URL(link.url).hostname) || OPENINGS.test(words);
    return near || meant ? points : 0;
  };
  return linksOf(page.body, page.finalUrl)
    .filter((link) => link.url !== page.finalUrl && !/\/(blog|news|press|legal)\//i.test(link.url))
    .map((link) => ({ link, points: score(link) }))
    .filter(({ points }) => points > 0)
    .sort((a, b) => b.points - a.points || a.link.url.length - b.link.url.length)
    .map(({ link }) => link);
}

/** The last two or three labels of a host: "jobs.acme.co.in" is "acme.co.in". */
export function siteOf(url: string): string {
  const parts = new URL(url).hostname.split(".");
  const short = parts.length > 2 && /^(co|com|org|net|ac|gov|edu)$/.test(parts.at(-2)!);
  return parts.slice(short ? -3 : -2).join(".");
}

export async function findCareerPage(
  app: App,
  input: { company?: string; website?: string },
): Promise<CareerPage> {
  const { jobs } = app;
  const company = input.company?.trim();
  if (!company && !input.website)
    throw new CrawlError("invalid_input", "Give a company name or its website.");
  if (company && !input.website) {
    const known = await jobs.knownSource(company);
    if (known)
      return {
        url: known.url,
        company: known.company,
        confidence: known.added_via === "name match" ? "likely" : "verified",
        evidence:
          known.added_via === "name match"
            ? "A public job board with this name lists open jobs."
            : `Saved source (${known.added_via}).`,
        source: known,
      };
  }
  const tried: string[] = [];
  const starts = input.website
    ? [
        {
          url: /^https?:/i.test(input.website) ? input.website : `https://${input.website}`,
          sure: true,
        },
      ]
    : guesses(company!).map((url) => ({ url, sure: false }));
  for (const start of starts) {
    let page: Page;
    try {
      page = await app.pages.load(start.url);
    } catch (error) {
      const known = toCrawlError(error);
      tried.push(`${start.url}: ${known.message}`);
      if (start.sure && known.code !== "http_error" && known.code !== "not_found") throw known;
      continue;
    }
    // A guessed address counts only when the page names the company.
    if (!start.sure && !names(page, company!)) {
      tried.push(`${start.url}: does not name ${company}`);
      continue;
    }
    const found = await follow(app, page, company ?? null, start.sure);
    if (found) return found;
    tried.push(`${start.url}: no careers link`);
  }
  if (company && canSearch(app.config))
    for (const hit of (await searchWeb(app.config, `${company} careers jobs`)).slice(0, 8)) {
      const board = readJobAddress(hit.url).board;
      const own = companyKey(siteOf(hit.url).split(".")[0]!) === companyKey(company);
      const named = board && companyKey(board.token).includes(companyKey(company));
      if (!named && !(own && PATH.test(hit.url))) continue;
      const source = jobs.sourceAt(hit.url, company, "web search");
      return {
        url: source.url,
        company,
        confidence: "likely",
        evidence: `Search result: ${hit.title}`,
        source,
      };
    }
  throw new CrawlError(
    "not_found",
    `No careers page was found${company ? ` for "${company}"` : ""}. Tried: ${tried.slice(0, 4).join("; ") || "saved sources"}.`,
    input.website
      ? "Do not guess an address. Ask the user for the careers page."
      : "Call find_career_page again with the company's website, or ask the user for it.",
  );
}

/** From a home page to its careers page, and on to the list when it is linked. */
async function follow(
  app: App,
  start: Page,
  company: string | null,
  sure: boolean,
): Promise<CareerPage | null> {
  const confidence = sure ? "verified" : "likely";
  const answer = (url: string, evidence: string): CareerPage => {
    const source = app.jobs.sourceAt(url, company, "careers page search");
    return { url: source.url, company: source.company, confidence, evidence, source };
  };
  const direct = findBoard(start);
  if (direct)
    return answer(
      app.jobs.boardAddress(direct),
      `${start.finalUrl} embeds or links ${direct.evidence}`,
    );
  let links = careerLinks(start);
  const linked = links.length > 0;
  if (!linked && !PATH.test(start.finalUrl))
    links = ["/careers", "/jobs"].map((path) => ({
      url: new URL(path, start.finalUrl).toString(),
      text: path,
    }));
  let unread: { url: string; why: string } | null = null;
  for (const link of links.slice(0, 3)) {
    if (readJobAddress(link.url).board)
      return answer(link.url, `${start.finalUrl} links to it as "${link.text}"`);
    let page: Page;
    try {
      page = await app.jobs.settled(await app.pages.load(link.url));
    } catch (error) {
      const known = toCrawlError(error);
      // A page the site links to exists, even when a program cannot read it.
      if (linked && known.code !== "not_found")
        unread ??= {
          url: link.url,
          why: `${start.finalUrl} links to it as "${link.text}". It could not be read: ${known.message}`,
        };
      continue;
    }
    const board = findBoard(page);
    if (board)
      return answer(
        app.jobs.boardAddress(board),
        `${page.finalUrl} embeds or links ${board.evidence}`,
      );
    const deeper = careerLinks(page).find((next) => OPENINGS.test(next.text));
    return answer(
      deeper?.url ?? page.finalUrl,
      `${deeper ? page.finalUrl : start.finalUrl} links to it as "${deeper?.text ?? link.text}"`,
    );
  }
  if (unread) return answer(unread.url, unread.why);
  return PATH.test(start.finalUrl)
    ? answer(start.finalUrl, "The address given is a careers page.")
    : null;
}

function guesses(company: string): string[] {
  const key = companyKey(company);
  return /^[a-z0-9]+$/.test(key)
    ? ["com", "io", "ai", "in", "co"].map((end) => `https://${key}.${end}/`)
    : [];
}

/** The page must use the name in its text, not only in its address. */
function names(page: Page, company: string): boolean {
  const $ = cheerio.load(page.body);
  const text = flat(
    `${$("title").first().text()} ${visibleText(page.body).slice(0, 20_000)}`,
  ).replace(/\S+\.(?:com|io|ai|in|co)\b/g, " ");
  return new RegExp(
    `(?<![a-z0-9])${flat(company).replace(/[^a-z0-9]+/g, "[^a-z0-9]*")}(?![a-z0-9])`,
  ).test(text);
}
