/** Small text helpers. Page text is untrusted data and is never executed. */
import * as cheerio from "cheerio";

const BLOCK =
  /<\/?(p|div|br|ul|ol|dl|dt|dd|h[1-6]|tr|table|section|article|header|footer|form|label|option|td|th|blockquote|pre)\b[^>]*>/gi;

export function decodeEntities(value: string): string {
  return /&[#a-z]/i.test(value)
    ? cheerio
        .load(
          `<x>${value.replace(/</g, "&lt;")}</x>`,
          null,
          false,
        )("x")
        .text()
    : value;
}

/** HTML to readable text: one line per block, "- " before list items. */
export function htmlToText(html: string): string {
  // Some boards return HTML that is itself entity-encoded.
  const source = !/<[a-z]/i.test(html) && /&lt;\/?[a-z]/i.test(html) ? decodeEntities(html) : html;
  return decodeEntities(
    source
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(BLOCK, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
