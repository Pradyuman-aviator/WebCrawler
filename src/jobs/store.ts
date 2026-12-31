/**
 * What is known about each source and opening. A read that failed or looks
 * wrong never closes a job: "could not check" is not "nothing open".
 */
import { type Db, idFor, iso, sha } from "../db.js";
import { interval } from "../schedule.js";
import { companyKey, flat } from "../text.js";
import { canonicalUrl, readJobAddress } from "./address.js";
import type { RawJob, SourceKind } from "./types.js";

const DAY = 86_400_000;
export type Source = {
  id: string;
  kind: SourceKind;
  token: string;
  url: string;
  company: string;
  company_key: string;
  watched: number;
  priority: string;
  added_at: number;
  added_via: string;
  strategy: string | null;
  pagination: string | null;
  health: "never" | "ok" | "empty" | "partial" | "suspicious" | "failed" | "needs_user";
  last_error: string | null;
  failures_in_row: number;
  last_attempt_at: number | null;
  last_success_at: number | null;
  last_count: number | null;
  usual_count: number | null;
  posts_per_day: number | null;
  next_check_at: number | null;
  lease_until: number;
  reported_at: number | null;
};

export type Job = {
  id: string;
  key: string;
  source_id: string | null;
  company: string;
  company_key: string;
  title: string;
  location: string;
  url: string;
  apply_url: string;
  requisition: string | null;
  description: string | null;
  posted_at: string | null;
  deadline_at: string | null;
  updated_token: string | null;
  extra: string;
  method: string;
  material: string;
  state: "open" | "unconfirmed" | "closed";
  missed: number;
  first_seen_at: number;
  last_seen_at: number;
  changed_at: number | null;
  change_note: string | null;
  closed_at: number | null;
};

export type Outcome = {
  status: Exclude<Source["health"], "never">;
  message: string;
  ms: number;
  strategy?: string | null;
  count?: number;
  added?: number;
  changed?: number;
  closed?: number;
};
export type Diff = { added: Job[]; changed: Job[]; closed: Job[]; unchanged: number };

export class Store {
  constructor(readonly db: Db) {}

  source(id: string): Source | undefined {
    return this.db.prepare("SELECT * FROM sources WHERE id=?").get(id) as Source | undefined;
  }
  sourceFor(kind: SourceKind, token: string): Source | undefined {
    return this.db.prepare("SELECT * FROM sources WHERE kind=? AND token=?").get(kind, token) as
      | Source
      | undefined;
  }
  sourcesOf(company: string): Source[] {
    return this.db
      .prepare(
        "SELECT * FROM sources WHERE company_key=? AND kind<>'page' ORDER BY last_success_at IS NULL, kind='site'",
      )
      .all(companyKey(company)) as Source[];
  }
  addSource(input: {
    kind: SourceKind;
    token: string;
    url: string;
    company: string;
    via: string;
  }): Source {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO sources(id,kind,token,url,company,company_key,added_at,added_via)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        idFor("src", `${input.kind}:${input.token}`),
        input.kind,
        input.token,
        input.url,
        input.company,
        companyKey(input.company),
        Date.now(),
        input.via,
      );
    return this.sourceFor(input.kind, input.token)!;
  }
  patchSource(id: string, changes: Partial<Source>): void {
    const names = Object.keys(changes);
    if (!names.length) return;
    this.db
      .prepare(
        `UPDATE sources SET ${names.map((name) => `${name}=@${name}`).join(",")} WHERE id=@id`,
      )
      .run({ ...changes, id });
  }

  watchedCompanies(): Source[] {
    return this.db
      .prepare("SELECT * FROM sources WHERE watched=1 AND kind<>'page' ORDER BY company_key")
      .all() as Source[];
  }
  /** A saved source by company name or address, without reading anything. */
  recall(wanted: string): Source | undefined {
    if (!/^https?:/i.test(wanted)) return this.sourcesOf(wanted)[0];
    const { board } = readJobAddress(wanted);
    return board
      ? this.sourceFor(board.kind, board.token)
      : this.sourceFor("site", canonicalUrl(wanted));
  }
  /** Jobs that appeared, changed or closed after a time, newest first. */
  eventsSince(sourceId: string, at: number): Job[] {
    return this.db
      .prepare(
        `SELECT * FROM jobs WHERE source_id=@id AND ((state<>'closed' AND (first_seen_at>@at OR changed_at>@at))
           OR (state='closed' AND closed_at>@at AND first_seen_at<=@at))
         ORDER BY MAX(first_seen_at, COALESCE(changed_at,0), COALESCE(closed_at,0)) DESC, id`,
      )
      .all({ id: sourceId, at }) as Job[];
  }
  checksOf(sourceId: string, limit: number) {
    return this.db
      .prepare(
        "SELECT at, outcome, count, message FROM checks WHERE source_id=? ORDER BY id DESC LIMIT ?",
      )
      .all(sourceId, limit) as Array<{
      at: number;
      outcome: string;
      count: number | null;
      message: string;
    }>;
  }
  host(url: string): { avg_ms: number | null; requests: number; failures: number } | undefined {
    return this.db
      .prepare("SELECT avg_ms, requests, failures FROM hosts WHERE host=?")
      .get(new URL(url).host) as
      | { avg_ms: number | null; requests: number; failures: number }
      | undefined;
  }

  /** Watched sources whose time has come. A lease keeps other servers away. */
  claimDue(limit: number, leaseMs: number): Source[] {
    const now = Date.now();
    return this.db
      .prepare(
        `UPDATE sources SET lease_until=? WHERE id IN (
           SELECT id FROM sources WHERE watched=1 AND lease_until<? AND COALESCE(next_check_at,0)<=?
           ORDER BY priority='high' DESC, COALESCE(next_check_at,0) LIMIT ?) RETURNING *`,
      )
      .all(now + leaseMs, now, now, limit) as Source[];
  }

  /** Writes down how a read went and when the next one is due. */
  remember(source: Source, read: Outcome): void {
    const now = Date.now();
    const good = ["ok", "empty", "partial"].includes(read.status);
    const count = read.count ?? 0;
    const failures_in_row = good ? 0 : source.failures_in_row + 1;
    const perDay = this.perDay(source);
    this.patchSource(source.id, {
      health: read.status,
      last_attempt_at: now,
      last_error: good ? null : read.message,
      failures_in_row,
      posts_per_day: perDay,
      lease_until: 0,
      next_check_at:
        now +
        interval(
          { priority: source.priority, health: read.status, failures_in_row },
          { perDay, count: good ? count : (source.last_count ?? 0) },
        ),
      ...(read.strategy ? { strategy: read.strategy } : {}),
      ...(good
        ? {
            last_success_at: now,
            last_count: count,
            usual_count:
              source.usual_count === null ? count : source.usual_count * 0.7 + count * 0.3,
          }
        : {}),
    });
    this.db
      .prepare(
        "INSERT INTO checks(source_id,at,outcome,strategy,count,added,changed,closed,ms,message) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        source.id,
        now,
        read.status,
        read.strategy ?? null,
        count,
        read.added ?? 0,
        read.changed ?? 0,
        read.closed ?? 0,
        read.ms,
        read.message,
      );
  }

  /** New jobs, or page changes, per day over the last 60 days. */
  private perDay(source: Source): number | null {
    const now = Date.now();
    const since = now - 60 * DAY;
    if (source.kind === "page") {
      const known = Math.min((now - source.added_at) / DAY, 60);
      if (known < 2) return null;
      const row = this.db
        .prepare("SELECT COUNT(*) n FROM checks WHERE source_id=? AND at>? AND changed>0")
        .get(source.id, since) as { n: number };
      return row.n / known;
    }
    // Jobs that were there at the first read count only by their posting date.
    const row = this.db
      .prepare(
        `SELECT COUNT(*) n, COUNT(posted_at) dated,
           SUM(posted_at IS NOT NULL AND posted_at>?) recent,
           SUM(posted_at IS NULL AND first_seen_at>?) seen
         FROM jobs WHERE source_id=?`,
      )
      .get(iso(since), Math.max(since, source.added_at + DAY), source.id) as {
      n: number;
      dated: number;
      recent: number | null;
      seen: number | null;
    };
    const days = row.dated ? 60 : Math.min((now - source.added_at) / DAY, 60);
    if (!row.n && source.added_at > now - 2 * DAY) return null;
    if (row.n && !row.dated && days < 2) return null;
    return ((row.recent ?? 0) + (row.seen ?? 0)) / Math.max(days, 1);
  }

  job(id: string): Job | undefined {
    return this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as Job | undefined;
  }
  jobAt(url: string): Job | undefined {
    const address = readJobAddress(url);
    return this.db
      .prepare("SELECT * FROM jobs WHERE key=? OR url IN (?,?) OR apply_url IN (?,?) LIMIT 1")
      .get(address.key, url, address.url, url, address.url) as Job | undefined;
  }

  setState(id: string, state: "open" | "closed"): void {
    this.db
      .prepare("UPDATE jobs SET state=?, missed=0, closed_at=? WHERE id=? AND state<>?")
      .run(state, state === "closed" ? Date.now() : null, id, state);
  }

  keyOf(raw: RawJob, source: Pick<Source, "kind" | "token"> | null): string {
    if (source && source.kind !== "site" && raw.jobId)
      return `${source.kind}:${source.token}:${raw.jobId}`;
    if (raw.extra.linked === false && raw.jobId)
      return `list:${canonicalUrl(raw.url)}:${raw.jobId}`;
    return readJobAddress(raw.url).key;
  }

  /**
   * Saves a listing and says what is new. `complete` is false when the read
   * was cut short or looks wrong; then jobs that are missing stay as they are.
   */
  record(
    raws: RawJob[],
    context: { source: Source | null; company: string; method: string; complete: boolean },
  ): Diff {
    const now = Date.now();
    const { source } = context;
    const diff: Diff = { added: [], changed: [], closed: [], unchanged: 0 };
    this.db
      .transaction(() => {
        const seen = new Set<string>();
        for (const raw of raws) {
          const key = this.keyOf(raw, source);
          if (seen.has(key)) continue;
          seen.add(key);
          const old = this.db.prepare("SELECT * FROM jobs WHERE key=?").get(key) as Job | undefined;
          const company = raw.company ?? old?.company ?? context.company;
          const next = {
            company,
            company_key: companyKey(company),
            title: raw.title,
            location: raw.location,
            url: canonicalUrl(raw.url),
            apply_url: raw.applyUrl,
            requisition: raw.requisition ?? old?.requisition ?? null,
            description: raw.description ?? old?.description ?? null,
            posted_at: raw.postedAt ?? old?.posted_at ?? null,
            deadline_at: raw.deadlineAt ?? old?.deadline_at ?? null,
            updated_token: raw.updatedToken,
            extra: JSON.stringify(raw.extra),
            method: context.method,
            last_seen_at: now,
          };
          const material = sha(
            [next.title, next.location, next.description ?? "", next.deadline_at ?? ""]
              .map(flat)
              .join("|"),
          );
          if (!old) {
            const id = idFor("job", key);
            this.db
              .prepare(
                `INSERT INTO jobs(id,key,source_id,company,company_key,title,location,url,apply_url,
                  requisition,description,posted_at,deadline_at,updated_token,extra,method,material,
                  first_seen_at,last_seen_at)
                 VALUES (@id,@key,@source_id,@company,@company_key,@title,@location,@url,@apply_url,
                  @requisition,@description,@posted_at,@deadline_at,@updated_token,@extra,@method,@material,
                  @last_seen_at,@last_seen_at)`,
              )
              .run({ ...next, id, key, source_id: source?.id ?? null, material });
            diff.added.push(this.job(id)!);
            continue;
          }
          // Text that was missing before is a first read, not an employer's edit.
          const firstRead = !old.description && Boolean(next.description);
          const note =
            old.state === "closed"
              ? "Opened again after closing"
              : old.material !== material && !firstRead
                ? describe(old, next)
                : "";
          this.db
            .prepare(
              `UPDATE jobs SET company=@company, company_key=@company_key, title=@title,
                location=@location, url=@url, apply_url=@apply_url, requisition=@requisition,
                description=@description, posted_at=@posted_at, deadline_at=@deadline_at,
                updated_token=@updated_token, extra=@extra, method=@method, material=@material,
                last_seen_at=@last_seen_at, state='open', missed=0, closed_at=NULL,
                source_id=COALESCE(source_id,@source_id),
                changed_at=CASE WHEN @note<>'' THEN @last_seen_at ELSE changed_at END,
                change_note=CASE WHEN @note<>'' THEN @note ELSE change_note END
               WHERE id=@id`,
            )
            .run({ ...next, material, note, id: old.id, source_id: source?.id ?? null });
          if (note) diff.changed.push(this.job(old.id)!);
          else diff.unchanged += 1;
        }
        if (!source || !context.complete) return;
        const rest = this.db
          .prepare("SELECT * FROM jobs WHERE source_id=? AND state<>'closed'")
          .all(source.id) as Job[];
        for (const job of rest) {
          if (seen.has(job.key)) continue;
          // One miss may be a glitch. The second one in a row closes the job.
          const closed = job.missed >= 1;
          this.db
            .prepare("UPDATE jobs SET missed=missed+1, state=?, closed_at=? WHERE id=?")
            .run(closed ? "closed" : "unconfirmed", closed ? now : null, job.id);
          if (closed) diff.closed.push(this.job(job.id)!);
        }
      })
      .immediate();
    return diff;
  }
}

function describe(old: Job, next: Pick<Job, "title" | "location" | "deadline_at" | "description">) {
  const parts: string[] = [];
  if (flat(old.title) !== flat(next.title)) parts.push(`title was "${old.title}"`);
  if (flat(old.location) !== flat(next.location))
    parts.push(`location was "${old.location || "not stated"}"`);
  if (old.deadline_at !== next.deadline_at)
    parts.push(`deadline was ${old.deadline_at?.slice(0, 10) ?? "not stated"}`);
  if (flat(old.description ?? "") !== flat(next.description ?? ""))
    parts.push("description edited");
  return parts.join("; ");
}

export const day = (at: string | number | null) =>
  at === null ? null : (typeof at === "number" ? iso(at) : at).slice(0, 10);
