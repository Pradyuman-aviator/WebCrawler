/**
 * Postings for the other benchmarks, read once from public feeds and kept in
 * bench/.out, which is not part of the repository.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { boardUrl } from "../src/jobs/address.js";
import { feedFor } from "../src/jobs/feeds.js";
import type { BoardKind, RawJob } from "../src/jobs/types.js";
import type { Page } from "../src/pages.js";

type Set = "first" | "second";
/** The first set was used to improve the rules. The second was read afterwards. */
const EMPLOYERS: Record<Set, Array<[BoardKind, string, string]>> = {
  first: [
    ["greenhouse", "gitlab", "GitLab"],
    ["greenhouse", "hackerrank", "HackerRank"],
    ["greenhouse", "zenoti", "Zenoti"],
    ["greenhouse", "cloudsek", "CloudSEK"],
    ["greenhouse", "groww", "Groww"],
    ["lever", "paytm", "Paytm"],
    ["lever", "cred", "CRED"],
    ["lever", "hevodata", "Hevo Data"],
    ["lever", "mindtickle", "Mindtickle"],
    ["ashby", "sarvam", "Sarvam"],
    ["ashby", "atlan", "Atlan"],
    ["ashby", "plane", "Plane"],
    ["ashby", "signoz", "SigNoz"],
  ],
  second: [
    ["greenhouse", "figma", "Figma"],
    ["greenhouse", "druva", "Druva"],
    ["greenhouse", "inmobi", "InMobi"],
    ["lever", "meesho", "Meesho"],
    ["lever", "porter", "Porter"],
    ["ashby", "spotdraft", "SpotDraft"],
    ["ashby", "supabase", "Supabase"],
    ["ashby", "posthog", "PostHog"],
  ],
};
export type Posting = RawJob & { id: string; employer: string };
/** `page` is only read for the sample: three postings of each employer in the first set. */
export type Snapshot = { postings: Posting[]; pages: Record<string, Page> };

export async function snapshot(set: Set = "first"): Promise<Snapshot> {
  const name = set === "first" ? "snapshot" : "snapshot-second";
  const file = fileURLToPath(new URL(`./.out/${name}.json`, import.meta.url));
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const app = createApp(loadConfig({ ...process.env, WEBCRAWLER_DATA_DIR: ":memory:" }));
  const all: Snapshot = { postings: [], pages: {} };
  await Promise.all(
    EMPLOYERS[set].map(async ([kind, token, employer]) => {
      const { jobs } = await feedFor(kind).list(app.net, token, { max: 1000 });
      const postings = jobs
        .map((job) => ({ ...job, employer, id: `${kind}:${token}:${job.jobId}` }))
        .sort((a, b) => a.id.localeCompare(b.id));
      all.postings.push(...postings);
      for (const { id, jobId } of spread(postings, set === "first" ? 3 : 0)) {
        const page = await app.pages.load(
          `${boardUrl(kind, token)}${kind === "greenhouse" ? "/jobs" : ""}/${jobId}`,
        );
        all.pages[id] = page;
      }
    }),
  );
  await app.close();
  mkdirSync(fileURLToPath(new URL("./.out", import.meta.url)), { recursive: true });
  writeFileSync(file, JSON.stringify(all));
  return all;
}
/** Evenly spaced, so the choice does not depend on what a posting says. */
export const spread = <T>(items: T[], count: number): T[] =>
  items.length <= count
    ? items
    : Array.from(
        { length: count },
        (_, i) => items[Math.floor(((i + 0.5) * items.length) / count)]!,
      );
