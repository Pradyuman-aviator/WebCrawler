/**
 * What is known about each source and opening. A read that failed or looks
 * wrong never closes a job: "could not check" is not "nothing open".
 */
import { type Db, idFor, iso, sha } from "../db.js";
import { companyKey, flat } from "../text.js";
import { canonicalUrl, readJobAddress } from "./address.js";
import type { RawJob, SourceKind } from "./types.js";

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
        "SELECT * FROM sources WHERE company_key=? ORDER BY last_success_at IS NULL, kind='site'",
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
    if (source && source.kind !== "site" && source.kind !== "rss" && raw.jobId)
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
