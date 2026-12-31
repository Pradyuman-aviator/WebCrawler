/** Small text helpers. Page text is untrusted data and is never executed. */
import * as cheerio from "cheerio";

const BLOCK = new Set(
  "address article aside blockquote br dd div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr label li main nav ol option p pre section table td th tr ul".split(
    " ",
  ),
);
const SKIP = new Set(["script", "style", "noscript", "template"]);

export function decodeEntities(value: string): string {
  if (!/&[#a-z]/i.test(value)) return value;
  return cheerio
    .load(
      `<x>${value.replace(/</g, "&lt;")}</x>`,
      null,
      false,
    )("x")
    .text();
}

/** HTML to readable text: one line per block, "- " before list items. */
export function htmlToText(html: string): string {
  // Some boards return HTML that is itself entity-encoded.
  const encoded = !/<[a-z]/i.test(html) && /&lt;\/?[a-z]/i.test(html);
  const $ = cheerio.load(encoded ? decodeEntities(html) : html, null, false);
  const out: string[] = [];
  const walk = (nodes: ReturnType<typeof $.root>[0]["children"]) => {
    for (const node of nodes) {
      if (node.type === "text") out.push(node.data);
      else if (node.type === "tag" && !SKIP.has(node.name)) {
        const block = BLOCK.has(node.name);
        if (block) out.push(node.name === "li" ? "\n- " : "\n");
        // Elements side by side are separate words even without a space.
        else if (out.length) out.push(" ");
        walk(node.children);
        if (block) out.push("\n");
        else out.push(" ");
      }
    }
  };
  walk($.root()[0]!.children);
  return tidy(out.join("").replace(/\n- \s*\n\s*/g, "\n- ")).replace(/ ([.,;:!?)])(?=\s|$)/g, "$1");
}

export const tidy = (text: string) =>
  text
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** One line, single spaces. */
export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** For comparing text while ignoring case, spacing and typographic marks. */
export const flat = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** The sentence or line around a match, short enough to show as proof. */
export function excerptAt(text: string, index: number, length: number): string {
  let start = index;
  while (start > 0 && index - start < 110 && !/[\n;]/.test(text[start - 1]!)) {
    if (text[start - 1] === "." && /\s/.test(text[start] ?? "")) break;
    start -= 1;
  }
  let end = index + length;
  while (end < text.length && end - index - length < 130) {
    if (/[\n;]/.test(text[end]!)) break;
    if (text[end] === "." && /\s/.test(text[end + 1] ?? " ")) break;
    end += 1;
  }
  return text
    .slice(start, end)
    .replace(/^[\s\-•*]+/, "")
    .trim();
}

export const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

export function normalizeCompany(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\s+(?:job board|careers?|jobs)$/, "")
    .replace(
      /\b(pvt|private|ltd|limited|inc|incorporated|llc|llp|corp|corporation|co|gmbh|ag|plc|technologies|technology|labs?|software|solutions|group|holdings)\b/g,
      " ",
    )
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
/** Falls back to the raw letters, so "Labs Inc" does not become nothing. */
export const companyKey = (value: string) =>
  (normalizeCompany(value) || value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")).replace(
    /\s+/g,
    "",
  );

/** "Rubrik Job Board" and "Gusto, Inc." are not what people say. */
export function cleanCompany(value: string): string {
  const short = oneLine(value)
    .replace(/\s+(?:job board|careers?|jobs)$/i, "")
    .replace(
      /(?:,\s*|\s+)(?:inc|llc|(?:software )?(?:private limited|pvt\.? ltd)|ltd|limited)\.?$/i,
      "",
    )
    .trim();
  return short || oneLine(value);
}

export const prettify = (token: string) =>
  token.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());

/**
 * A date without a time lasts until that day has ended everywhere on earth,
 * so a job is not lost on the last day to apply.
 */
export function isPast(deadline: string | null): boolean {
  if (!deadline) return false;
  const wholeDay = !deadline.includes("T") || /T00:00:00(?:\.0+)?Z$/.test(deadline);
  return Date.parse(deadline) + (wholeDay ? 36 * 3_600_000 : 0) < Date.now();
}

export const toIsoDate = (value: unknown): string | null => {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
