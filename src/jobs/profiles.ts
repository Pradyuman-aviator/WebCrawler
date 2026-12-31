/**
 * What was learned about each careers page: rules, tested before use, with
 * every older version kept so a bad change can be undone.
 */
import { z } from "zod";
import { CrawlError } from "../errors.js";
import type { Model } from "../model.js";
import type { Page } from "../pages.js";
import { flat } from "../text.js";
import { canonicalUrl } from "./address.js";
import {
  applyRules,
  looksLikeTitle,
  type Proposal,
  proposeRules,
  Rules,
  textGroups,
} from "./rules.js";
import type { Source, Store } from "./store.js";
import type { RawJob } from "./types.js";

/** Jobs known to be on the page: the examples new rules must find again. */
type Example = { title: string; url: string };
export type Profile = {
  id: number;
  site: string;
  version: number;
  /** candidate: found, but it missed the examples, so it is not in use. */
  state: "active" | "retired" | "candidate";
  rules: Rules;
  origin: "rule" | "model";
  note: string | null;
  created_at: number;
};
export type Reading = { jobs: RawJob[]; profile: Profile; note: string | null };

export class Profiles {
  constructor(
    private readonly store: Store,
    private readonly model: Model,
  ) {}

  versions(site: string): Profile[] {
    const rows = this.store.db
      .prepare("SELECT * FROM profiles WHERE site=? ORDER BY version DESC")
      .all(site) as Array<Omit<Profile, "rules"> & { rules: string }>;
    return rows.map((row) => ({ ...row, rules: Rules.parse(JSON.parse(row.rules)) }));
  }

  /**
   * Reads the list with the active rules, or repairs them. null: no list found.
   * The model is only asked when `ask` is set.
   */
  async read(source: Source, page: Page, ask = true): Promise<Reading | null> {
    const versions = this.versions(source.id);
    const examples = this.examples(source);
    const usual = source.usual_count ?? 0;
    const active = versions.find((profile) => profile.state === "active");
    const now = active ? applyRules(page, active.rules) : [];
    const problem = active ? wrongWith(now, examples, usual) : null;
    if (active && !problem) return { jobs: now, profile: active, note: null };

    // The site may have gone back to an earlier design.
    for (const old of versions.filter((profile) => profile.state === "retired")) {
      const jobs = applyRules(page, old.rules);
      if (wrongWith(jobs, examples, usual)) continue;
      return {
        jobs,
        profile: this.activate(old),
        note: `Version ${active?.version} failed (${problem}); went back to version ${old.version}.`,
      };
    }

    const [best] = proposeRules(page);
    const proposal: (Proposal & { origin: "rule" | "model" }) | null = best
      ? { ...best, origin: "rule" }
      : ask
        ? await this.askModel(page)
        : null;
    if (!proposal) {
      if (active && now.length && !examples.length)
        return { jobs: now, profile: active, note: null };
      if (active && ask)
        throw new CrawlError(
          "unreadable",
          `The page layout changed (${problem}) and no new rules could be found.`,
          "Do not report this as no jobs. Ask the user to open the page.",
        );
      return null;
    }
    if (active && now.length >= proposal.jobs.length)
      return { jobs: now, profile: active, note: null };
    const missed = missing(proposal.jobs, examples);
    // Rules that find none of the known jobs are only used when a later read agrees.
    const again = versions.find(
      (profile) =>
        profile.state === "candidate" &&
        JSON.stringify(profile.rules) === JSON.stringify(proposal.rules),
    );
    if (missed && !again) {
      this.add(source.id, proposal, "candidate", examples, missed);
      throw new CrawlError(
        "unreadable",
        `The page layout changed (${problem ?? "new layout"}). New rules found ${proposal.jobs.length} jobs, but ${missed}, so they are not used yet.`,
        "Do not report this as no jobs. Check again later.",
      );
    }
    const note = active
      ? `Version ${active.version} failed (${problem}); learned new rules.`
      : null;
    const profile = again
      ? this.activate(again)
      : this.activate(this.add(source.id, proposal, "candidate", examples, note));
    return { jobs: proposal.jobs, profile, note };
  }

  /** Puts an older version back in use, by its number or the one before. */
  rollback(site: string, version?: number): Profile {
    const versions = this.versions(site);
    const active = versions.find((profile) => profile.state === "active");
    const target = versions.find((profile) =>
      version
        ? profile.version === version
        : profile.state === "retired" && profile.version < (active?.version ?? 0),
    );
    if (!target)
      throw new CrawlError(
        "not_found",
        `There is no ${version ? `version ${version}` : "earlier version"} for this source.`,
        `Known versions: ${versions.map((profile) => profile.version).join(", ") || "none"}.`,
      );
    return this.activate(target);
  }

  private examples(source: Source): Example[] {
    return this.store.db
      .prepare(
        "SELECT title, url FROM jobs WHERE source_id=? AND state='open' AND method LIKE 'learned:%' ORDER BY last_seen_at DESC LIMIT 60",
      )
      .all(source.id) as Example[];
  }

  private add(
    site: string,
    proposal: Proposal & { origin: "rule" | "model" },
    state: Profile["state"],
    examples: Example[],
    note: string | null,
  ): Profile {
    this.store.db
      .prepare(
        `INSERT INTO profiles(site,version,state,rules,origin,examples,note,created_at)
         VALUES (@site,(SELECT COALESCE(MAX(version),0)+1 FROM profiles WHERE site=@site),@state,@rules,@origin,@examples,@note,@at)`,
      )
      .run({
        site,
        state,
        rules: JSON.stringify(proposal.rules),
        origin: proposal.origin,
        examples: JSON.stringify(
          examples.length
            ? examples
            : proposal.jobs.slice(0, 20).map(({ title, url }) => ({ title, url })),
        ),
        note,
        at: Date.now(),
      });
    return this.versions(site)[0]!;
  }

  private activate(profile: Profile): Profile {
    this.store.db
      .transaction(() => {
        this.store.db
          .prepare("UPDATE profiles SET state='retired' WHERE site=? AND state='active'")
          .run(profile.site);
        this.store.db.prepare("UPDATE profiles SET state='active' WHERE id=?").run(profile.id);
      })
      .immediate();
    return { ...profile, state: "active" };
  }

  /**
   * For titles the role words do not know, such as other languages. The model
   * only picks a group by number; the jobs still come from the page.
   */
  private async askModel(page: Page) {
    const groups = textGroups(page);
    if (!groups.length) return null;
    const answer = await this.model.ask({
      task: `The page has these groups of repeated text. Which group lists the job titles of open positions? Answer {"group": number}, or {"group": null} when none does.`,
      page: groups
        .map(
          ({ samples }, i) => `Group ${i + 1}: ${samples.map((s) => JSON.stringify(s)).join(", ")}`,
        )
        .join("\n"),
      schema: z.object({ group: z.number().int().min(1).max(groups.length).nullable() }),
    });
    const chosen = answer?.group ? groups[answer.group - 1] : undefined;
    return chosen
      ? {
          rules: chosen.rules,
          jobs: applyRules(page, chosen.rules),
          score: 1,
          origin: "model" as const,
        }
      : null;
  }
}

/** Why a result cannot be trusted, or null. */
function wrongWith(jobs: RawJob[], examples: Example[], usual: number): string | null {
  if (!jobs.length) return "no jobs were found";
  if (usual >= 10 && jobs.length < usual * 0.4)
    return `only ${jobs.length} of about ${Math.round(usual)} jobs were found`;
  const titled = jobs.filter((job) => looksLikeTitle(job.title)).length;
  const names = new Set(jobs.map((job) => flat(job.title)));
  const known = examples.filter((item) => names.has(flat(item.title))).length;
  return titled >= jobs.length * 0.5 || (known > 0 && known >= examples.length * 0.5)
    ? null
    : "the text found does not look like job titles";
}

/** New rules must find at least half of the known jobs again. */
function missing(jobs: RawJob[], examples: Example[]): string | null {
  if (examples.length < 3) return null;
  const known = new Set(jobs.flatMap((job) => [flat(job.title), canonicalUrl(job.url)]));
  const found = examples.filter(
    (item) => known.has(flat(item.title)) || known.has(item.url),
  ).length;
  return found >= examples.length * 0.5
    ? null
    : `only ${found} of ${examples.length} known jobs were among them`;
}
