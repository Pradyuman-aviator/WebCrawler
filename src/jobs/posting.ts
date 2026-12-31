/** Job postings that a page describes as structured data (schema.org). */
import * as cheerio from "cheerio";
import { safeUrl } from "../content.js";
import { cleanCompany, htmlToText, oneLine, toIsoDate } from "../text.js";
import type { RawJob } from "./types.js";

type Node = { [key: string]: unknown };
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const listOf = (value: unknown): unknown[] =>
  value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
const text = (value: unknown): string => {
  if (typeof value === "string" || typeof value === "number") return oneLine(String(value));
  if (isNode(value)) return text(value.name ?? value.value ?? value["@value"] ?? "");
  return "";
};

/** Every object in the page's JSON-LD blocks, at any depth. */
export function jsonLdNodes(html: string): Node[] {
  const $ = cheerio.load(html);
  const found: Node[] = [];
  const walk = (value: unknown, depth: number) => {
    if (depth > 8) return;
    if (Array.isArray(value)) for (const item of value) walk(item, depth + 1);
    else if (isNode(value)) {
      found.push(value);
      for (const item of Object.values(value)) if (typeof item === "object") walk(item, depth + 1);
    }
  };
  $('script[type*="ld+json"]').each((_, el) => {
    const source = $(el).text();
    try {
      walk(JSON.parse(source), 0);
    } catch {
      try {
        // Raw line breaks inside strings are the usual mistake.
        walk(JSON.parse(source.replace(/\s+/g, " ")), 0);
      } catch {
        // Not usable; the next method on the ladder takes over.
      }
    }
  });
  return found;
}

export function readPostings(html: string, pageUrl: string): RawJob[] {
  return jsonLdNodes(html)
    .filter((node) => listOf(node["@type"]).some((type) => /(^|\/)JobPosting$/.test(String(type))))
    .map((job) => {
      const url = safeUrl(text(job.url), pageUrl)?.toString() ?? pageUrl;
      const workplace = /TELECOMMUTE/i.test(text(job.jobLocationType)) ? "Remote" : undefined;
      const employmentType = listOf(job.employmentType).map(text).filter(Boolean).join(", ");
      const salary = readSalary(job.baseSalary);
      return {
        jobId: text(job.identifier) || null,
        company: text(job.hiringOrganization) ? cleanCompany(text(job.hiringOrganization)) : null,
        title: htmlToText(text(job.title)),
        location: [
          ...new Set(
            [
              ...listOf(job.jobLocation).map(readPlace),
              ...(workplace ? listOf(job.applicantLocationRequirements).map(text) : []),
            ].filter(Boolean),
          ),
        ].join("; "),
        url,
        applyUrl: url,
        description: htmlToText(typeof job.description === "string" ? job.description : "") || null,
        postedAt: toIsoDate(text(job.datePosted)),
        deadlineAt: toIsoDate(text(job.validThrough)),
        requisition: text(job.identifier) || null,
        updatedToken: null,
        extra: {
          ...(employmentType ? { employmentType } : {}),
          ...(workplace ? { workplace } : {}),
          ...(salary ? { salary } : {}),
        },
      };
    })
    .filter((job) => job.title);
}

function readPlace(place: unknown): string {
  if (!isNode(place)) return text(place);
  const address = place.address;
  if (!isNode(address)) return text(address) || text(place);
  const parts = [address.addressLocality, address.addressRegion, address.addressCountry]
    .map(text)
    .filter((part) => part && !/^(null|undefined|n\/a)$/i.test(part));
  return [...new Set(parts)].join(", ") || text(place);
}

function readSalary(value: unknown): string {
  if (!isNode(value)) return "";
  const amount = isNode(value.value) ? value.value : value;
  const low = text(amount.minValue ?? amount.value);
  const high = text(amount.maxValue);
  if (!Number(low) && !Number(high)) return "";
  const unit = text(amount.unitText).toLowerCase();
  return oneLine(
    `${text(value.currency)} ${low}${high && high !== low ? `-${high}` : ""}${unit ? ` per ${unit}` : ""}`,
  );
}
