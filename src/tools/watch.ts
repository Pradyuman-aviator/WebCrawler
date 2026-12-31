/** Tools that remember: watched companies, new companies, people and sites. */
import { z } from "zod";
import { iso } from "../db.js";
import { CrawlError } from "../errors.js";
import { discoverCompanies as discover, findLeads } from "../jobs/public.js";
import { NO_LINKS } from "../jobs/service.js";
import type { Job, Source } from "../jobs/store.js";
import { clip } from "../text.js";
import { jobRow, toRow } from "./jobs.js";
import { envelope, fitRows, is, nextOffset, offset, tool } from "./tool.js";

const eventRow = jobRow.extend({
  event: z.enum(["new", "changed", "closed"]),
  note: z.string().optional().describe("What changed."),
});
const watchRow = z.object({
  company: z.string(),
  url: z.string(),
  status: z.string(),
  open_jobs: z.int().nullable(),
  checked_at: z.string().nullable(),
  next_check_at: z.string().nullable(),
  message: z.string().optional(),
});
const toWatchRow = (source: Source): z.input<typeof watchRow> => ({
  company: source.company,
  url: source.url,
  status: source.health,
  open_jobs: source.last_count,
  checked_at: source.last_attempt_at ? iso(source.last_attempt_at) : null,
  next_check_at: source.next_check_at ? iso(source.next_check_at) : null,
  ...(source.last_error ? { message: clip(source.last_error, 150) } : {}),
});

export const monitorCompany = tool({
  name: "monitor_company",
  description:
    "Watch a company's jobs and get only what is new, changed or closed since the last call. Leave company out to see all watched companies.",
  input: z.object({
    company: z.string().optional().describe("Company name or careers page address."),
    stop: z.boolean().default(false).describe("Stop watching this company."),
    priority: z.enum(["normal", "high"]).optional().describe("'high' is checked every 45 minutes."),
    since: z.string().optional().describe("Show changes after this time instead."),
    offset,
  }),
  output: z.object({
    ...envelope,
    since: z.string().nullable().optional(),
    total: z.int().optional(),
    events: z.array(eventRow).optional(),
    next_offset: nextOffset,
    watched: z.array(watchRow).optional(),
  }),
  async run(app, input) {
    const { store } = app.jobs;
    const budget = app.config.MAX_RESULT_CHARS - 900;
    if (!input.company) {
      const all = store.watchedCompanies().map(toWatchRow);
      const { rows, next_offset } = fitRows(all, input.offset, 100, budget);
      return all.length
        ? { status: is("ok"), watched: rows, ...(next_offset ? { next_offset } : {}) }
        : {
            status: is("empty"),
            message: "No company is watched.",
            next: "Call monitor_company with a company name.",
          };
    }
    const source = await app.jobs.resolve(input.company);
    if (input.stop) {
      store.patchSource(source.id, { watched: 0 });
      return { status: is("ok"), message: `${source.company} is no longer watched.` };
    }
    const asked = input.since ? Date.parse(input.since) : null;
    if (asked !== null && Number.isNaN(asked))
      throw new CrawlError("invalid_input", "since must be a time like 2026-01-31T09:00:00Z.");
    store.patchSource(source.id, {
      watched: 1,
      ...(input.priority ? { priority: input.priority } : {}),
    });
    const read = input.offset ? null : await app.jobs.readIfStale(source, undefined, 60_000);
    // The read may have found that the jobs live on another board.
    const used = read?.source ?? source;
    if (used.id !== source.id) store.patchSource(used.id, { watched: 1 });
    const since = asked ?? used.reported_at;
    const now = Date.now();
    const failed = read && !["ok", "empty"].includes(read.status);
    const trouble = failed
      ? {
          status: is(read.status),
          message: read.message,
          ...(read.next ? { next: read.next } : {}),
        }
      : null;
    if (since === null) {
      if (trouble && read!.status !== "partial") return { ...trouble, watched: [toWatchRow(used)] };
      store.patchSource(used.id, { reported_at: now });
      return {
        status: trouble?.status ?? is("ok"),
        message: `Now watching ${used.company}. ${read?.count ?? 0} jobs are open today; the next call shows only what changed.`,
        next: "Call find_jobs to see the open jobs.",
        since: null,
        watched: [toWatchRow(store.source(used.id)!)],
      };
    }
    const events = store.eventsSince(used.id, since).map((job) => ({
      event: eventOf(job, since),
      ...(job.change_note && eventOf(job, since) === "changed"
        ? { note: clip(job.change_note, 160) }
        : {}),
      ...toRow(job),
    }));
    const { rows, next_offset } = fitRows(events, input.offset, 100, budget);
    if (!next_offset) store.patchSource(used.id, { reported_at: now });
    const links =
      rows.length &&
      store.eventsSince(used.id, since).some((job) => job.extra.includes('"linked":false'));
    return {
      status: trouble?.status ?? is(events.length ? "ok" : "empty"),
      message: [
        trouble?.message,
        events.length
          ? `${events.length} changes since ${iso(since)}.`
          : `Nothing new since ${iso(since)}${trouble ? ", as far as could be read" : ""}.`,
        links ? NO_LINKS : null,
      ]
        .filter(Boolean)
        .join(" "),
      ...(next_offset
        ? { next: `Call again with since ${iso(since)} and offset ${next_offset} for more.` }
        : trouble?.next
          ? { next: trouble.next }
          : {}),
      since: iso(since),
      total: events.length,
      events: rows,
      ...(next_offset ? { next_offset } : {}),
    };
  },
});
const eventOf = (job: Job, since: number): "new" | "changed" | "closed" =>
  job.state === "closed" ? "closed" : job.first_seen_at > since ? "new" : "changed";

export const discoverCompanies = tool({
  name: "discover_companies",
  description:
    "Find companies that are hiring, by topic and place, when the user names no company. Then call find_career_page with the company and its website.",
  input: z.object({
    query: z.string().default("").describe("Topic or skill, like 'payments' or 'python'."),
    location: z.string().default("").describe("City, country, or 'remote'."),
    limit: z.int().min(1).max(100).default(15),
    offset,
  }),
  output: z.object({
    ...envelope,
    total: z.int(),
    companies: z.array(
      z.object({
        company: z.string(),
        about: z.string(),
        website: z.string().nullable(),
        location: z.string(),
        source: z.string(),
        source_url: z.string(),
      }),
    ),
    next_offset: nextOffset,
  }),
  readOnly: true,
  async run(app, input) {
    const { rows, failed } = await discover(app, input);
    const page = fitRows(rows, input.offset, input.limit, app.config.MAX_RESULT_CHARS - 700);
    if (!rows.length && failed.length)
      throw new CrawlError("network", `The company lists could not be read. ${failed.join("; ")}`);
    return {
      status: is(failed.length ? "partial" : rows.length ? "ok" : "empty"),
      ...(failed.length ? { message: `Not read: ${failed.join("; ")}` } : {}),
      next: rows.length
        ? "Call find_career_page with a company and its website, then find_jobs."
        : "Use one broader word in query, or leave location out.",
      total: rows.length,
      companies: page.rows,
      ...(page.next_offset ? { next_offset: page.next_offset } : {}),
    };
  },
});

export const findReferralLeads = tool({
  name: "find_referral_leads",
  description:
    "Find public profiles of people at a company the user could ask for a referral. It never contacts anyone; the user writes every message.",
  input: z.object({
    company: z.string().min(1),
    role: z.string().default("").describe("Kind of person, like 'recruiter' or 'backend'."),
    limit: z.int().min(1).max(30).default(10),
  }),
  output: z.object({
    ...envelope,
    leads: z.array(
      z.object({
        name: z.string(),
        url: z.string(),
        about: z.string(),
        why: z.string().describe("Why this person is linked to the company."),
        source: z.string(),
      }),
    ),
  }),
  readOnly: true,
  async run(app, input) {
    const { rows, failed } = await findLeads(app, input.company, input.role);
    const page = fitRows(rows, 0, input.limit, app.config.MAX_RESULT_CHARS - 700);
    if (!rows.length && failed.length)
      throw new CrawlError("network", `The public sources could not be read. ${failed.join("; ")}`);
    return {
      status: is(failed.length ? "partial" : rows.length ? "ok" : "empty"),
      message: [
        rows.length ? "Membership may be out of date." : "No public profile was found.",
        ...failed.map((text) => `Not read: ${text}`),
      ].join(" "),
      next: rows.length
        ? "Show these to the user. Do not write to anyone."
        : "Tell the user to look for people they already know there.",
      leads: page.rows,
    };
  },
});

export const siteMemory = tool({
  name: "site_memory",
  description:
    "See what is remembered about a jobs source: how it is read, past failures, next check and rule versions. It can also put an older rule version back.",
  input: z.object({
    company: z.string().describe("Company name or careers page address."),
    use_version: z.int().min(1).optional().describe("Rule version to go back to."),
  }),
  output: z.object({
    ...envelope,
    source: watchRow.extend({
      kind: z.string(),
      read_with: z.string().nullable(),
      pagination: z.string().nullable(),
      last_success_at: z.string().nullable(),
      usual_jobs: z.number().nullable(),
      new_jobs_per_day: z.number().nullable(),
      failures_in_row: z.int(),
      response_ms: z.number().nullable(),
    }),
    checks: z.array(
      z.object({
        at: z.string(),
        result: z.string(),
        jobs: z.int().nullable(),
        message: z.string(),
      }),
    ),
    rule_versions: z.array(
      z.object({
        version: z.int(),
        state: z.string(),
        origin: z.string(),
        note: z.string().nullable(),
        learned_at: z.string(),
      }),
    ),
  }),
  async run(app, input) {
    const { store, profiles } = app.jobs;
    const source = store.recall(input.company);
    if (!source)
      throw new CrawlError(
        "not_found",
        `Nothing is remembered about "${input.company}".`,
        "Call find_jobs with this company first.",
      );
    if (input.use_version) profiles.rollback(source.id, input.use_version);
    const host = store.host(source.url);
    const round = (value: number | null) => (value === null ? null : Math.round(value * 100) / 100);
    return {
      status: is("ok"),
      ...(input.use_version ? { message: `Version ${input.use_version} is in use again.` } : {}),
      source: {
        ...toWatchRow(source),
        kind: source.kind,
        read_with: source.strategy,
        pagination: source.pagination,
        last_success_at: source.last_success_at ? iso(source.last_success_at) : null,
        usual_jobs: round(source.usual_count),
        new_jobs_per_day: round(source.posts_per_day),
        failures_in_row: source.failures_in_row,
        response_ms: round(host?.avg_ms ?? null),
      },
      checks: store.checksOf(source.id, 8).map((check) => ({
        at: iso(check.at),
        result: check.outcome,
        jobs: check.count,
        message: clip(check.message, 160),
      })),
      rule_versions: profiles
        .versions(source.id)
        .slice(0, 10)
        .map((profile) => ({
          version: profile.version,
          state: profile.state,
          origin: profile.origin,
          note: profile.note,
          learned_at: iso(profile.created_at),
        })),
    };
  },
});
