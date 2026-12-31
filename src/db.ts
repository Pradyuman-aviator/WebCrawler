/** One SQLite file holds site memory, learned rules, jobs and crawl progress. */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

export type Db = Database.Database;

/** Each entry runs once, in order. Add new ones at the end. */
const MIGRATIONS = [
  `
  CREATE TABLE hosts (
    host TEXT PRIMARY KEY,
    next_at INTEGER NOT NULL DEFAULT 0,
    delay_ms INTEGER NOT NULL DEFAULT 0,
    robots TEXT, robots_at INTEGER, robots_state TEXT,
    requests INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    avg_ms REAL
  );
  -- The latest copy of each page, for conditional requests and paging.
  CREATE TABLE pages (
    url TEXT PRIMARY KEY, final_url TEXT NOT NULL, status INTEGER NOT NULL,
    type TEXT NOT NULL, body BLOB NOT NULL, etag TEXT, modified TEXT,
    via TEXT NOT NULL, fetched_at INTEGER NOT NULL, ms INTEGER NOT NULL
  );
  -- Readable text of watched pages, one row per real change.
  CREATE TABLE snapshots (
    id INTEGER PRIMARY KEY, url TEXT NOT NULL, hash TEXT NOT NULL,
    title TEXT, text TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX snapshots_url ON snapshots(url, id);
  -- A careers source or a watched page: the memory kept per site.
  CREATE TABLE sources (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, token TEXT NOT NULL,
    url TEXT NOT NULL, company TEXT NOT NULL, company_key TEXT NOT NULL,
    watched INTEGER NOT NULL DEFAULT 0, priority TEXT NOT NULL DEFAULT 'normal',
    added_at INTEGER NOT NULL, added_via TEXT NOT NULL,
    strategy TEXT, pagination TEXT,
    health TEXT NOT NULL DEFAULT 'never', last_error TEXT,
    failures_in_row INTEGER NOT NULL DEFAULT 0,
    last_attempt_at INTEGER, last_success_at INTEGER,
    last_count INTEGER, usual_count REAL, posts_per_day REAL,
    next_check_at INTEGER, lease_until INTEGER NOT NULL DEFAULT 0,
    UNIQUE(kind, token)
  );
  CREATE TABLE checks (
    id INTEGER PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    at INTEGER NOT NULL, outcome TEXT NOT NULL, strategy TEXT, count INTEGER,
    added INTEGER, changed INTEGER, closed INTEGER, ms INTEGER, message TEXT
  );
  CREATE INDEX checks_source ON checks(source_id, id);
  -- Learned extraction rules. Old versions stay for rollback.
  CREATE TABLE profiles (
    id INTEGER PRIMARY KEY, site TEXT NOT NULL, version INTEGER NOT NULL,
    state TEXT NOT NULL, rules TEXT NOT NULL, origin TEXT NOT NULL,
    examples TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL,
    UNIQUE(site, version)
  );
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE,
    source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
    company TEXT NOT NULL, company_key TEXT NOT NULL,
    title TEXT NOT NULL, location TEXT NOT NULL,
    url TEXT NOT NULL, apply_url TEXT NOT NULL, requisition TEXT,
    description TEXT, posted_at TEXT, deadline_at TEXT, updated_token TEXT,
    extra TEXT NOT NULL DEFAULT '{}', method TEXT NOT NULL,
    material TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open',
    missed INTEGER NOT NULL DEFAULT 0,
    first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
    changed_at INTEGER, change_note TEXT, closed_at INTEGER
  );
  CREATE INDEX jobs_source ON jobs(source_id, state);
  CREATE INDEX jobs_company ON jobs(company_key);
  CREATE TABLE crawls (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, input TEXT NOT NULL,
    state TEXT NOT NULL, message TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL, finished_at INTEGER
  );
  CREATE TABLE crawl_pages (
    crawl_id TEXT NOT NULL REFERENCES crawls(id) ON DELETE CASCADE,
    url TEXT NOT NULL, state TEXT NOT NULL, title TEXT, chars INTEGER,
    via TEXT, error TEXT, at INTEGER NOT NULL, PRIMARY KEY (crawl_id, url)
  );
  `,
  `
  -- The model is asked once per question and text.
  CREATE TABLE answers (key TEXT PRIMARY KEY, answer TEXT NOT NULL, at INTEGER NOT NULL);
  -- What the caller was already told about a watched company.
  ALTER TABLE sources ADD COLUMN reported_at INTEGER;
  `,
];

export function openDb(dataDir: string): Db {
  if (dataDir !== ":memory:") mkdirSync(dataDir, { recursive: true });
  const db = new Database(dataDir === ":memory:" ? dataDir : join(dataDir, "webcrawler.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  // An immediate transaction: two servers starting together migrate only once.
  db.transaction(() => {
    const done = db.pragma("user_version", { simple: true }) as number;
    for (const step of MIGRATIONS.slice(done)) db.exec(step);
    db.pragma(`user_version = ${MIGRATIONS.length}`);
  }).immediate();
  return db;
}

export const newId = (prefix: string) => `${prefix}_${randomBytes(5).toString("hex")}`;
/** The same input always gives the same short id. */
export const idFor = (prefix: string, value: string) => `${prefix}_${sha(value).slice(0, 10)}`;
export const sha = (value: string) => createHash("sha256").update(value).digest("hex");
export const iso = (at: number) => new Date(at).toISOString();
