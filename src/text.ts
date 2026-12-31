/** Small text helpers. Page text is untrusted data and is never executed. */
import * as cheerio from "cheerio";

const BLOCK =
  /<\/?(p|div|br|ul|ol|dl|dt|dd|h[1-6]|tr|table|section|article|header|footer|form|label|option|td|th|blockquote|pre)\b[^>]*>/gi;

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
  const source = encoded ? decodeEntities(html) : html;
  return tidy(
    decodeEntities(
      source
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, " ")
        .replace(/<li\b[^>]*>/gi, "\n- ")
        .replace(BLOCK, "\n")
        .replace(/<[^>]+>/g, " "),
    ),
  );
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

export const toIsoDate = (value: unknown): string | null => {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
