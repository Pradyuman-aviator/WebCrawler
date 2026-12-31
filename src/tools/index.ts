import { extractJob, findJobs } from "./jobs.js";
import type { Tool } from "./tool.js";
import { scrape } from "./web.js";

export const TOOLS: Tool[] = [scrape, findJobs, extractJob];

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
