/**
 * Reads a careers page that has no known feed. Each step is cheaper and more
 * certain than the next: a linked job board, structured data, then rules.
 */
import * as cheerio from "cheerio";
import { linksOf } from "../content.js";
import type { Page } from "../pages.js";
import { readJobAddress } from "./address.js";
import type { BoardKind } from "./types.js";

export type BoardLink = { kind: BoardKind; token: string; evidence: string };

/**
 * The job board a page embeds or mostly links to. One stray link to another
 * company's board is not enough.
 */
export function findBoard(page: Page): BoardLink | null {
  const direct = readJobAddress(page.finalUrl).board;
  if (direct) return { ...direct, evidence: page.finalUrl };
  const $ = cheerio.load(page.body);
  const embeds = $("iframe[src],script[src]")
    .toArray()
    .map((el) => $(el).attr("src") ?? "");
  for (const src of embeds) {
    const board = boardIn(src, page.finalUrl);
    if (board) return { ...board, evidence: src };
  }
  const inline = page.body.match(
    /boards(?:-api)?\.greenhouse\.io\/(?:embed\/job_board\/js\?for=|v1\/boards\/)([\w-]+)|api\.ashbyhq\.com\/posting-api\/job-board\/([\w%-]+)|api\.lever\.co\/v0\/postings\/([\w-]+)/i,
  );
  if (inline) {
    const kind = inline[1] ? "greenhouse" : inline[2] ? "ashby" : "lever";
    const token = decodeURIComponent((inline[1] ?? inline[2] ?? inline[3])!).toLowerCase();
    return { kind, token, evidence: inline[0] };
  }
  const counts = new Map<string, BoardLink & { count: number }>();
  // Addresses in the page's own data count too: many lists only link to a
  // local copy of the posting and keep the board's address for "Apply".
  const written = [...page.body.matchAll(BOARD_URL)].map((match) => match[0]);
  const links = new Set([...linksOf(page.body, page.finalUrl).map((link) => link.url), ...written]);
  for (const link of links) {
    const board = boardIn(link, page.finalUrl);
    if (!board) continue;
    const key = `${board.kind}:${board.token}`;
    const known = counts.get(key);
    // A link to the whole board says more than a link to one posting.
    const weight = readJobAddress(link).jobId ? 1 : 2;
    if (known) known.count += weight;
    else counts.set(key, { ...board, evidence: link, count: weight });
  }
  const best = [...counts.values()].sort((a, b) => b.count - a.count)[0];
  return best && best.count >= 2 ? best : null;
}

const BOARD_URL =
  /https:\/\/(?:jobs\.ashbyhq\.com|jobs(?:\.eu)?\.lever\.co|(?:job-)?boards(?:\.eu)?\.greenhouse\.io|[\w-]+\.wd\d+\.myworkdayjobs\.com)\/[\w%./-]+/g;

function boardIn(address: string, base: string) {
  try {
    return readJobAddress(new URL(address, base).toString()).board;
  } catch {
    return null;
  }
}

const NONE =
  /\b(?:(?:there are |we have )?(?:currently |right now )?no (?:current(?:ly)? |open |available |active )*(?:job )?(?:openings|positions|vacancies|roles|jobs|opportunities)\b[^.\n]{0,60}|(?:we(?:'re| are) )?not (?:currently |actively )?hiring\b[^.\n]{0,40}|0 (?:open )?(?:jobs|positions|openings|roles) (?:found|available)?|no (?:jobs|results|positions) (?:found|match\w*|available)\b)/i;
/** The page's own words that nothing is open, or null. */
export const saysNoneOpen = (text: string): string | null => text.match(NONE)?.[0].trim() ?? null;
