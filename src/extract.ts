/**
 * Reads named fields from any page: structured data first, then labels on the
 * page, then the local model. Every value comes with the words it was read from.
 */
import * as cheerio from "cheerio";
import { z } from "zod";
import { visibleText } from "./content.js";
import { type Field, field, type Origin, unknown } from "./evidence.js";
import { checked, passages } from "./jobs/unclear.js";
import type { Model } from "./model.js";
import type { Page } from "./pages.js";
import { clip, htmlToText, oneLine } from "./text.js";

const keyOf = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
type Found = { value: string; quote: string; depth: number };

export async function extractFields(
  page: Page,
  names: string[],
  model: Model,
): Promise<Record<string, Field>> {
  const origin = { url: page.finalUrl, at: page.fetchedAt };
  const $ = cheerio.load(page.body);
  const data = structured($);
  const text = visibleText(page.body);
  const labels = labelled($, text);
  const fields: Record<string, Field> = {};
  for (const name of names) {
    const key = keyOf(name);
    fields[name] =
      pick(data.get(key), { ...origin, method: "json_ld" }, "verified") ??
      pick(labels.get(key), { ...origin, method: "rule", text }, "stated") ??
      unknown(origin);
  }
  const open = names.filter((name) => fields[name]!.value === null);
  if (!open.length) return fields;
  const Answer = z.object({
    value: z.string().max(300).nullable(),
    quote: z.string().max(400).nullable(),
  });
  const answer = await model.ask({
    task: `Find these on the page:\n${open.map((name) => `- ${name}`).join("\n")}\nFor each give "value" (short) and "quote" (the exact words copied from the page). Use null for both when the page does not say.`,
    page: passages(
      text,
      open.map((name) => new RegExp(name.replace(/[^\p{L}\p{N}]+/gu, "|"), "iu")),
      12_000,
    ),
    schema: z.object(Object.fromEntries(open.map((name) => [name, Answer]))),
  });
  for (const name of open) {
    const found = (answer as Record<string, z.output<typeof Answer>> | null)?.[name];
    const value = found && checked(found.value, found.quote, text);
    if (value)
      fields[name] = field({ ...origin, method: "model", text }, value, found.quote, "unclear");
  }
  return fields;
}

/** The value nearest the top. Different values at one level are a doubt. */
function pick(
  found: Found[] | undefined,
  origin: Omit<Origin, "text"> & { text?: string },
  sure: "verified" | "stated",
): Field | null {
  if (!found?.length) return null;
  const top = Math.min(...found.map((item) => item.depth));
  const best = found.filter((item) => item.depth === top);
  const [first] = best;
  const same = best.every((item) => item.value === first!.value);
  const made = field(
    { ...origin, text: origin.text ?? first!.quote },
    clip(first!.value, 500),
    first!.quote,
    same ? sure : "unclear",
  );
  return made.value === null ? null : made;
}

const add = (map: Map<string, Found[]>, name: string, item: Found) => {
  const key = keyOf(name);
  if (!key || !item.value) return;
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
};

/** Values from JSON-LD, then meta tags and microdata one level further down. */
function structured($: cheerio.CheerioAPI): Map<string, Found[]> {
  const map = new Map<string, Found[]>();
  const walk = (node: unknown, depth: number, name: string | null) => {
    if (Array.isArray(node)) for (const item of node) walk(item, depth, name);
    else if (node && typeof node === "object") {
      const { name: label } = node as { name?: unknown };
      // {"author": {"name": "Ada"}} says who the author is.
      if (name && typeof label === "string") walk(label, depth, name);
      for (const [key, value] of Object.entries(node))
        if (!key.startsWith("@") || key === "@graph")
          walk(value, key === "@graph" ? depth : depth + 1, key === "@graph" ? null : key);
    } else if (name && node !== null && node !== undefined) {
      const raw = String(node);
      const value = /<[a-z]/i.test(raw) ? oneLine(htmlToText(raw)) : oneLine(raw);
      add(map, name, { value, quote: value, depth });
    }
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      walk(JSON.parse($(el).text()), 0, null);
    } catch {
      // Broken markup is common; the other sources still count.
    }
  });
  $("meta[content]").each((_, el) => {
    const name = $(el).attr("property") ?? $(el).attr("name") ?? $(el).attr("itemprop") ?? "";
    const value = oneLine($(el).attr("content") ?? "");
    add(map, name.split(/[:.]/).at(-1) ?? "", { value, quote: value, depth: 20 });
  });
  $("[itemprop]:not(meta)").each((_, el) => {
    const value = oneLine($(el).attr("content") ?? $(el).attr("datetime") ?? $(el).text());
    add(map, $(el).attr("itemprop") ?? "", { value, quote: value, depth: 10 });
  });
  return map;
}

/** "Price: 20", definition lists and two-column tables. */
function labelled($: cheerio.CheerioAPI, text: string): Map<string, Found[]> {
  const map = new Map<string, Found[]>();
  $("dt").each((_, el) => {
    const value = oneLine($(el).nextAll("dd").first().text());
    add(map, $(el).text(), { value, quote: value, depth: 0 });
  });
  $("tr").each((_, el) => {
    const cells = $(el).children("th,td");
    if (cells.length !== 2) return;
    const value = oneLine(cells.eq(1).text());
    add(map, cells.eq(0).text(), { value, quote: value, depth: 0 });
  });
  for (const line of text.split("\n")) {
    const match = line.match(/^[\s\-•]*([^:]{2,40}):\s*(\S.{0,300})$/);
    if (match) add(map, match[1]!, { value: oneLine(match[2]!), quote: oneLine(line), depth: 1 });
  }
  return map;
}
