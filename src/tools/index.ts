import {
  checkEligibility,
  checkJobStatus,
  detectDuplicate,
  extractJob,
  extractQuestions,
  findCareerPage,
  findJobs,
} from "./jobs.js";
import { batchScrape, crawl, crawlStatus, diff, extract, map, monitor, verify } from "./site.js";
import type { Tool } from "./tool.js";
import { discoverCompanies, findReferralLeads, monitorCompany, siteMemory } from "./watch.js";
import { scrape, searchWeb } from "./web.js";

export const TOOLS: Tool[] = [
  searchWeb,
  scrape,
  findCareerPage,
  findJobs,
  extractJob,
  checkJobStatus,
  checkEligibility,
  extractQuestions,
  detectDuplicate,
  discoverCompanies,
  monitorCompany,
  findReferralLeads,
  siteMemory,
  batchScrape,
  map,
  crawl,
  crawlStatus,
  extract,
  verify,
  monitor,
  diff,
];

/** "all", "core", or names separated by commas. A wrong name is an error. */
export function chooseTools(choice: string): Tool[] {
  const wanted = choice
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (!wanted.length || wanted.includes("all")) return TOOLS;
  const names = new Set(TOOLS.map((tool) => tool.name));
  const wrong = wanted.filter((name) => name !== "core" && !names.has(name));
  if (wrong.length)
    throw new Error(
      `Unknown tools: ${wrong.join(", ")}. Known: core, all, ${[...names].join(", ")}`,
    );
  return TOOLS.filter(
    (tool) => wanted.includes(tool.name) || (tool.core && wanted.includes("core")),
  );
}
