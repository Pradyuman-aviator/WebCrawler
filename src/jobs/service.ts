/** The job tools' engine: resolves employers, reads sources, finds and explains jobs. */
import * as cheerio from "cheerio";
import { PAGE_BREAK } from "../browser.js";
import { readContent, visibleText } from "../content.js";
import { type Db, idFor, iso } from "../db.js";
import { CrawlError, toCrawlError } from "../errors.js";
import { type Field, field, type Origin, unknown } from "../evidence.js";
import type { Model } from "../model.js";
import type { Net } from "../net.js";
import type { Page, Pages } from "../pages.js";
import { cleanCompany, companyKey, isPast, oneLine, prettify } from "../text.js";
import { boardUrl, canonicalUrl, readJobAddress } from "./address.js";
import { careerLinks } from "./careers.js";
import employers from "./employers.json" with { type: "json" };
import { readFacts } from "./facts.js";
import { feedFor, isBoard } from "./feeds.js";
import { matchesPlace } from "./places.js";
import { readPostings } from "./posting.js";
import { Profiles } from "./profiles.js";
import { type Requirement, readRequirements } from "./requirements.js";
import { applyRules, hasMoreButton, hasNextButton, nextPage, statedTotal } from "./rules.js";
import { findBoard, saysNoneOpen } from "./site.js";
import { type Diff, type Job, type Source, Store } from "./store.js";
import { matchScore, readLevel } from "./titles.js";
import type { BoardKind, Listing, Question, RawJob } from "./types.js";
import { askRequirements, askUnclear } from "./unclear.js";

export type ReadStatus = "ok" | "empty" | "partial" | "suspicious" | "failed" | "needs_user";
export type SourceRead = {
  source: Source;
  status: ReadStatus;
  message: string;
  next: string | null;
  count: number;
  total: number | null;
  strategy: string | null;
  diff: Diff;
};
type SiteRead = {
  listing: Listing;
  strategy: string;
  none: string | null;
  /** Set when the jobs were found at another source than the one asked for. */
  source?: Source;
  note?: string | null;
};
const MAX_PAGES = 20;
export const NO_LINKS =
  "Jobs are listed, but the page gives no link for some of them. Their url is the list page; do not build links yourself.";
const FRESH = 30 * 60_000;
const NO_DIFF: Diff = { added: [], changed: [], closed: [], unchanged: 0 };

export class Jobs {
  readonly store: Store;
  readonly profiles: Profiles;
  constructor(
    db: Db,
    private readonly net: Net,
    private readonly pages: Pages,
    private readonly model: Model,
  ) {
    this.store = new Store(db);
    this.profiles = new Profiles(this.store, model);
  }

  /** Turns "Stripe" or a careers address into the source that lists its jobs. */
  async resolve(input: string): Promise<Source> {
    const wanted = input.trim();
    if (/^https?:\/\//i.test(wanted) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(wanted)) {
      const url = this.net.checkUrl(/^https?:/i.test(wanted) ? wanted : `https://${wanted}`);
      return this.sourceAt(url.toString(), null, "address");
    }
    const known = await this.knownSource(wanted);
    if (known) return known;
    throw new CrawlError(
      "not_found",
      `No careers source is known for "${wanted}".`,
      `Call find_career_page with company "${wanted}", then call find_jobs with the address it returns.`,
    );
  }

  /** A saved source, a known employer, or a job board with the company's name. */
  async knownSource(company: string): Promise<Source | null> {
    const saved = this.store.sourcesOf(company)[0];
    if (saved) return saved;
    const key = companyKey(company);
    const listed = employers.find(
      ([, token, name]) =>
        companyKey(name ?? prettify(token!)) === key || companyKey(token!) === key,
    );
    if (!listed) return this.guess(company);
    const [kind, token, name] = listed as [BoardKind, string, string?];
    return this.addBoard(kind, token, name ?? prettify(token), "known employer");
  }
  boardAddress(board: { kind: BoardKind; token: string }): string {
    return boardUrl(board.kind, board.token);
  }

  sourceAt(url: string, company: string | null, via: string): Source {
    const board = readJobAddress(url).board;
    if (board)
      return this.addBoard(
        board.kind,
        board.token,
        company ?? prettify(boardName(board.token)),
        via,
      );
    const page = canonicalUrl(url);
    const host = new URL(page).hostname.replace(/^(www|careers|jobs)\./, "");
    return this.store.addSource({
      kind: "site",
      token: page,
      url: page,
      company: company ?? prettify(host.split(".")[0]!),
      via,
    });
  }

  addBoard(kind: BoardKind, token: string, company: string, via: string): Source {
    return this.store.addSource({ kind, token, url: boardUrl(kind, token), company, via });
  }

  /** Tries the company's name as a board name on the open job-board feeds. */
  private async guess(company: string): Promise<Source | null> {
    const names = [
      companyKey(company),
      company
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, ""),
    ];
    for (const kind of ["greenhouse", "ashby", "lever"] as const)
      for (const token of new Set(names.filter(Boolean))) {
        try {
          const list = await feedFor(kind).list(this.net, token, { max: 1 });
          if (list.jobs.length)
            return this.addBoard(kind, token, list.company ?? company, "name match");
        } catch (error) {
          if (toCrawlError(error).code === "rate_limited") break;
        }
      }
    return null;
  }

  /** Reads one source and records what happened, whatever happened. */
  async read(source: Source, options: { query?: string; max?: number } = {}): Promise<SourceRead> {
    const started = Date.now();
    const max = options.max ?? 1000;
    let result: SourceRead;
    let current = source;
    try {
      const found: SiteRead = isBoard(source.kind)
        ? {
            listing: await feedFor(source.kind).list(this.net, source.token, { ...options, max }),
            strategy: `api:${source.kind}`,
            none: "The employer's feed lists no jobs.",
          }
        : await this.readSite(source);
      current = found.source ?? source;
      result = this.judge(
        current,
        found.listing,
        found.strategy,
        found.none,
        Boolean(options.query),
      );
      if (found.note) result.message += ` ${found.note}`;
    } catch (error) {
      const known = toCrawlError(error);
      result = {
        source: current,
        status: known.code === "needs_user" ? "needs_user" : "failed",
        message: known.message,
        next: known.next,
        count: 0,
        total: null,
        strategy: null,
        diff: NO_DIFF,
      };
    }
    const { status, message, strategy, count, diff } = result;
    this.store.remember(result.source, {
      status,
      message,
      strategy,
      count,
      added: diff.added.length,
      changed: diff.changed.length,
      closed: diff.closed.length,
      ms: Date.now() - started,
    });
    return { ...result, source: this.store.source(result.source.id) ?? result.source };
  }

  /**
   * The page as a visitor sees it, when its plain HTML says that nothing is
   * open: many sites write "0 jobs" first and let a script fill the list.
   */
  async settled(page: Page): Promise<Page> {
    return saysNoneOpen(visibleText(page.body)) ? ((await this.rendered(page)) ?? page) : page;
  }
  private async rendered(page: Page): Promise<Page | null> {
    if (page.via === "browser") return null;
    const shown = await this.pages
      .load(page.finalUrl, { render: "always", maxAgeMs: 60_000 })
      .catch(() => null);
    return shown?.via === "browser" ? shown : null;
  }

  /** Plain HTML first, then a browser, and the model only for what is left. */
  private async readSite(source: Source): Promise<SiteRead> {
    // Its lists come from an address robots.txt closes, so its pages look empty.
    if (/(^|\.)smartrecruiters\.com$/.test(new URL(source.url).hostname))
      throw new CrawlError(
        "robots_disallowed",
        "SmartRecruiters does not let programs read its job lists.",
      );
    let page = await this.settled(await this.pages.load(source.url, { maxAgeMs: 60_000 }));
    const plain = await this.readList(source, page, false);
    if (plain) return plain;
    const shown = await this.rendered(page);
    if (shown) page = shown;
    const read = await this.readList(source, page, true);
    if (read) return read;
    const none = saysNoneOpen(visibleText(page.body));
    // "0 jobs" in plain HTML may only mean that no script has run yet.
    if (none && (page.via === "browser" || !none.startsWith("0")))
      return {
        listing: { url: page.finalUrl, company: null, jobs: [], complete: true, total: 0 },
        strategy: "page",
        none: `The page says: "${none}".`,
      };
    // The list may be one click away, on this site or on a job board.
    for (const link of careerLinks(page).slice(0, 2)) {
      const linked = readJobAddress(link.url).board;
      if (linked) return this.readBoard(source, linked);
      const next = await this.pages.load(link.url, { maxAgeMs: 60_000 }).catch(() => null);
      if (!next || next.finalUrl === page.finalUrl) continue;
      const target = this.sourceAt(next.finalUrl, source.company, source.url);
      const inner = await this.readList(target, await this.settled(next), true);
      if (inner) return { source: target, ...inner };
    }
    throw new CrawlError(
      "unreadable",
      "The page loaded, but no job list was recognised on it.",
      "Do not report this as no jobs and do not make up job links. Ask the user to open the page.",
    );
  }

  /** The jobs on one page: its job board, its own data, then learned rules. */
  private async readList(source: Source, page: Page, ask: boolean): Promise<SiteRead | null> {
    const board = findBoard(page);
    if (board) return this.readBoard(source, board);
    const postings = readPostings(page.body, page.finalUrl);
    if (!postings.length) return this.readLearned(source, page, ask);
    return {
      listing: {
        url: page.finalUrl,
        company: postings[0]!.company,
        jobs: postings,
        complete: !endsEarly(page),
        total: null,
      },
      strategy: "json_ld",
      none: null,
    };
  }

  private async readBoard(source: Source, board: { kind: BoardKind; token: string }) {
    const listing = await feedFor(board.kind).list(this.net, board.token, { max: 1000 });
    return {
      listing,
      strategy: `api:${board.kind}`,
      none: "The employer's feed lists no jobs.",
      source: this.addBoard(board.kind, board.token, listing.company ?? source.company, source.url),
    };
  }

  /** Learned rules over every page of the list. */
  async readLearned(source: Source, first: Page, ask = true): Promise<SiteRead | null> {
    let page = first;
    const buttons = source.pagination === "load_more" || source.pagination === "next_button";
    if (buttons || hasMoreButton(page.body) || hasNextButton(page.body)) {
      const more = await this.pages
        .load(page.finalUrl, { render: "always", loadMore: 15, nextPages: MAX_PAGES - 1 })
        .catch(() => null);
      if (more) page = more;
    }
    const read = await this.profiles.read(source, page, ask);
    if (!read) return null;
    const jobs = new Map(read.jobs.map((job) => [`${job.url}|${job.jobId}`, job]));
    let pagination = page === first ? "one_page" : "load_more";
    if (page.body.includes(PAGE_BREAK)) pagination = "next_button";
    let cut = hasNextButton(page.body);
    for (let i = 1, next = nextPage(page); next; next = nextPage(page), i += 1) {
      if (i >= MAX_PAGES) {
        cut = true;
        break;
      }
      pagination = "next_link";
      page = await this.pages.load(next, { maxAgeMs: 60_000 });
      const before = jobs.size;
      for (const job of applyRules(page, read.profile.rules))
        jobs.set(`${job.url}|${job.jobId}`, job);
      if (jobs.size === before) break;
    }
    this.store.patchSource(source.id, { pagination });
    const stated = statedTotal(visibleText(first.body));
    const short = stated !== null && stated > jobs.size;
    const list = [...jobs.values()];
    return {
      listing: {
        url: first.finalUrl,
        company: null,
        jobs: list,
        complete: !cut && !short && !endsEarly(first),
        total: short ? stated : null,
      },
      strategy: `learned:${read.profile.rules.kind}`,
      none: null,
      note:
        [read.note, list.some((job) => job.extra.linked === false) ? NO_LINKS : null]
          .filter(Boolean)
          .join(" ") || null,
    };
  }

  /** An empty or shrunken list is only believed when there is a reason to. */
  private judge(
    source: Source,
    listing: Listing,
    strategy: string,
    none: string | null,
    filtered: boolean,
  ): SourceRead {
    const count = listing.jobs.length;
    const before = source.last_count ?? 0;
    const usual = source.usual_count ?? 0;
    const base = { source, count, total: listing.total, strategy, next: null };
    if (count === 0 && !filtered) {
      const repeated = source.health === "suspicious" && source.failures_in_row >= 2;
      if (none && (before === 0 || repeated)) {
        const diff = this.store.record([], {
          source,
          company: source.company,
          method: strategy,
          complete: true,
        });
        return { ...base, status: "empty", message: none, diff };
      }
      return {
        ...base,
        status: "suspicious",
        message: `The source listed ${before} jobs before and none now. Nothing was closed.`,
        next: "Do not report this as no jobs. Check again later or open the page.",
        diff: NO_DIFF,
      };
    }
    const shrunk = !filtered && usual >= 10 && count < usual * 0.4;
    const diff = this.store.record(listing.jobs, {
      source,
      company: listing.company ?? source.company,
      method: strategy,
      complete: listing.complete && !filtered && !shrunk,
    });
    if (shrunk)
      return {
        ...base,
        diff,
        status: "suspicious",
        message: `Only ${count} jobs were read; about ${Math.round(usual)} is usual. Nothing was closed.`,
        next: "Treat the list as incomplete.",
      };
    if (!listing.complete && !filtered)
      return {
        ...base,
        diff,
        status: "partial",
        message: `Read ${count} of ${listing.total ?? "an unknown number of"} jobs.`,
        next: "Narrow the search with a query to see others.",
      };
    return { ...base, status: "ok", message: `Read ${count} jobs.`, diff };
  }

  /** Reads again only when the last good read is not recent. */
  async readIfStale(source: Source, query?: string, fresh = FRESH): Promise<SourceRead> {
    const big = source.kind === "workday" && query;
    if (!big && source.last_success_at && Date.now() - source.last_success_at < fresh) {
      const count = source.last_count ?? 0;
      return {
        source,
        status: source.health as ReadStatus,
        message: `Read ${count} jobs at ${iso(source.last_success_at)}.`,
        next: null,
        count,
        total: null,
        strategy: source.strategy,
        diff: NO_DIFF,
      };
    }
    if (!big) return this.read(source, { max: 1000 });
    let worst: SourceRead | null = null;
    for (const term of splitTerms(query).slice(0, 4)) {
      const read = await this.read(source, { query: term, max: 200 });
      if (!worst || worst.status === "ok") worst = read;
    }
    return worst ?? this.read(source, { max: 200 });
  }

  /** Watched companies are read again when they are due. */
  async refreshSaved(limit: number, budgetMs: number): Promise<SourceRead[]> {
    const until = Date.now() + budgetMs;
    const due = this.store.db
      .prepare(
        `SELECT * FROM sources WHERE watched=1 AND kind<>'page' AND COALESCE(next_check_at,0)<=?
         ORDER BY COALESCE(next_check_at,0) LIMIT ?`,
      )
      .all(Date.now(), limit) as Source[];
    const reads: SourceRead[] = [];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let next = due.shift(); next && Date.now() < until; next = due.shift())
          reads.push(await this.read(next));
      }),
    );
    return reads;
  }
  countSaved(): number {
    const row = this.store.db
      .prepare("SELECT COUNT(*) n FROM sources WHERE last_success_at IS NOT NULL AND kind<>'page'")
      .get() as { n: number };
    return row.n;
  }

  search(filter: {
    sources?: string[];
    query?: string;
    location?: string;
    level?: "intern" | "entry" | "senior";
    postedWithinDays?: number;
  }): Job[] {
    const since = filter.postedWithinDays
      ? iso(Date.now() - filter.postedWithinDays * 86_400_000)
      : null;
    const rows = this.store.db
      .prepare(
        `SELECT * FROM jobs WHERE state<>'closed'
         ${filter.sources ? `AND source_id IN (${filter.sources.map(() => "?").join(",") || "''"})` : ""}`,
      )
      .all(...(filter.sources ?? [])) as Job[];
    return rows
      .map((job) => ({ job, score: matchAny(filter.query, job) }))
      .filter(({ job, score }) => {
        if (score <= 0 || isPast(job.deadline_at)) return false;
        const workplace = (JSON.parse(job.extra) as RawJob["extra"]).workplace ?? "";
        if (filter.location && !matchesPlace(`${job.location} ${workplace}`, filter.location))
          return false;
        if (since && (job.posted_at ?? iso(job.first_seen_at)) < since) return false;
        const level = readLevel(job.title);
        if (filter.level === "senior") return level === "senior";
        if (filter.level === "intern") return level === "intern";
        return filter.level !== "entry" || level === "entry" || level === "intern";
      })
      .sort(
        (a, b) => b.score - a.score || (b.job.posted_at ?? "").localeCompare(a.job.posted_at ?? ""),
      )
      .map(({ job }) => job);
  }

  /** Saved jobs that could be the same opening: same company, or same title. */
  lookalikes(job: Job): Job[] {
    return this.store.db
      .prepare(
        "SELECT * FROM jobs WHERE id<>? AND state<>'closed' AND (company_key=? OR title=? COLLATE NOCASE) LIMIT 3000",
      )
      .all(job.id, job.company_key, job.title) as Job[];
  }

  /** The saved job for an id or address. An unknown id is an error. */
  lookup(input: string): Job | undefined {
    const wanted = input.trim();
    if (!/^job_/.test(wanted)) return this.store.jobAt(this.net.checkUrl(wanted).toString());
    const job = this.store.job(wanted);
    if (job) return job;
    throw new CrawlError(
      "not_found",
      `There is no saved job ${wanted}.`,
      "Call find_jobs to get current job ids.",
    );
  }

  /** Every known field of one posting, each with its proof. */
  async extract(input: string): Promise<Extracted> {
    const known = this.lookup(input);
    const url = known?.url ?? this.net.checkUrl(input).toString();
    const board = this.boardOf(known, url);
    if (board) {
      const one = await feedFor(board.kind).one(this.net, board.token, board);
      const source = this.store.sourceFor(board.kind, board.token);
      const company =
        one.job.company ?? known?.company ?? source?.company ?? prettify(boardName(board.token));
      return this.explain(one.job, company, {
        origin: { url: one.url, at: Date.now(), method: "api" },
        source: source ?? null,
        questions: one.questions,
        strategy: `api:${board.kind}`,
        page: null,
      });
    }
    if (known && (JSON.parse(known.extra) as RawJob["extra"]).linked === false)
      return this.fromList(known);
    const page = await this.pages.load(url);
    return this.fromPage(page, known ?? null);
  }

  /** A job without a page of its own: only what the list says is known. */
  private fromList(job: Job): Extracted {
    const origin = { url: job.url, at: job.last_seen_at, method: "rule" as const };
    const text = `${job.title}\n${job.location}`;
    const fields: Record<string, Field> = {
      title: field({ ...origin, text }, job.title, job.title, "stated"),
      location: field({ ...origin, text }, job.location, job.location, "stated"),
    };
    for (const name of EXPECTED) fields[name] = unknown(origin);
    return {
      job,
      fields,
      requirements: [],
      description: job.description ?? "",
      questions: null,
      strategy: "list",
    };
  }

  boardOf(job: Job | undefined, url: string) {
    const named = job?.key.match(/^(greenhouse|lever|ashby|workday):(.+):([^:]+)$/);
    if (named)
      return { kind: named[1] as BoardKind, token: named[2]!, jobId: named[3]!, url: job!.url };
    const address = readJobAddress(url);
    return address.board && address.jobId ? { ...address.board, jobId: address.jobId, url } : null;
  }

  /** What one loaded page says about a posting. */
  async fromPage(page: Page, known: Job | null): Promise<Extracted> {
    const at = canonicalUrl(page.finalUrl);
    const postings = readPostings(page.body, page.finalUrl);
    const posting =
      postings.length === 1 ? postings[0] : postings.find((job) => canonicalUrl(job.url) === at);
    const context = { source: null, questions: null, page };
    if (posting) {
      posting.url = page.finalUrl;
      return this.explain(posting, posting.company ?? known?.company ?? "", {
        ...context,
        origin: { url: page.finalUrl, at: page.fetchedAt, method: "json_ld" },
        strategy: "json_ld",
      });
    }
    // The employer's own page may only frame a posting on a known board.
    const board = findBoard(page);
    const jobId = readJobAddress(page.finalUrl).jobId;
    if (board && jobId) {
      const one = await feedFor(board.kind).one(this.net, board.token, {
        jobId,
        url: page.finalUrl,
      });
      return this.explain(
        one.job,
        one.job.company ?? known?.company ?? prettify(boardName(board.token)),
        {
          ...context,
          origin: { url: one.url, at: Date.now(), method: "api" },
          questions: one.questions,
          strategy: `api:${board.kind}`,
        },
      );
    }
    const content = await readContent(page);
    const $ = cheerio.load(page.body);
    const heading = oneLine($("h1").first().text()) || content.title;
    if (!heading || content.markdown.length < 200)
      throw new CrawlError(
        "unreadable",
        "The page loaded, but it does not look like a job posting.",
      );
    const siteName = oneLine($('meta[property="og:site_name"]').attr("content") ?? "");
    const job: RawJob = {
      jobId: null,
      company: siteName ? cleanCompany(siteName) : null,
      title: heading,
      location: known?.location ?? "",
      url: page.finalUrl,
      applyUrl: page.finalUrl,
      description: visibleText(page.body),
      postedAt: null,
      deadlineAt: null,
      requisition: null,
      updatedToken: null,
      extra: {},
    };
    return this.explain(job, job.company ?? known?.company ?? "", {
      ...context,
      origin: { url: page.finalUrl, at: page.fetchedAt, method: "rule" },
      strategy: "page",
    });
  }

  private async explain(
    raw: RawJob,
    company: string,
    context: {
      origin: Omit<Origin, "text">;
      source: Source | null;
      questions: Question[] | null;
      strategy: string;
      page: Page | null;
    },
  ): Promise<Extracted> {
    const description = raw.description ?? "";
    this.store.record([{ ...raw, company: company || null }], {
      source: context.source,
      company: company || "Unknown",
      method: context.strategy,
      complete: false,
    });
    const job = this.store.job(idFor("job", this.store.keyOf(raw, context.source)))!;
    const given = {
      title: raw.title,
      company: raw.company,
      location: raw.location,
      workplace: raw.extra.workplace,
      employment_type: raw.extra.employmentType,
      department: raw.extra.department,
      requisition_id: raw.requisition,
      posted_at: raw.postedAt,
      deadline: raw.deadlineAt,
      salary: raw.extra.salary,
    };
    // For data the quote is the value itself, as the source gave it.
    const data: Origin = {
      ...context.origin,
      text: Object.values(given).filter(Boolean).join("\n"),
    };
    const fields: Record<string, Field> = {};
    const sure = context.origin.method === "rule" ? "stated" : "verified";
    for (const [name, value] of Object.entries(given))
      fields[name] = field(data, value ?? null, value, sure);
    if (!fields.company!.value && company)
      fields.company = {
        ...unknown(context.origin),
        value: company,
        evidence: `Name of the job board: ${context.source?.url ?? raw.url}`,
        method: "rule",
        confidence: "stated",
      };
    const prose: Origin = {
      ...context.origin,
      method: "pattern",
      text: `${raw.location}\n${raw.title}\n${description}`,
    };
    for (const [name, fact] of Object.entries(readFacts(raw.title, raw.location, description)))
      if (!fields[name]?.value)
        fields[name] = field(prose, fact.value, fact.evidence, fact.confidence);
    for (const name of EXPECTED) fields[name] ??= unknown(context.origin);
    await askUnclear(this.model, prose.text, context.origin, fields);
    // "GitLab" in a GitLab posting is the employer, not a skill.
    let requirements = readRequirements(description).filter(
      ({ skills }) => !skills.some((name) => companyKey(name) === companyKey(company)),
    );
    if (!requirements.length && description.length > 300)
      requirements = await askRequirements(this.model, description);
    return {
      job,
      fields,
      requirements,
      description,
      questions: context.questions,
      strategy: context.strategy,
    };
  }
}

/** A page that stops in the middle may have lost some of its jobs. */
const endsEarly = (page: Page) => /<body/i.test(page.body) && !/<\/(?:body|html)>/i.test(page.body);

/** "software, data, AI" means any of the three. */
export const splitTerms = (query: string | undefined): string[] =>
  (query ?? "")
    .split(/[,;|]|\bor\b/i)
    .map((term) => term.trim())
    .filter(Boolean);
const matchAny = (query: string | undefined, job: Job): number => {
  const terms = splitTerms(query);
  return terms.length
    ? Math.max(...terms.map((term) => matchScore(term, job.title, job.description)))
    : 1;
};

/** Always reported, so a missing one is visible as unknown. */
const EXPECTED = [
  "experience_years",
  "graduation_batch",
  "education",
  "minimum_marks",
  "stipend",
  "start_date",
  "duration",
  "work_authorization",
];
export type Extracted = {
  job: Job;
  fields: Record<string, Field>;
  requirements: Requirement[];
  description: string;
  questions: Question[] | null;
  strategy: string;
};

const boardName = (token: string) => token.replace(/^eu\//, "").split("/")[0]!;
