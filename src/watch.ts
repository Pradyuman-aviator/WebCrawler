/** Watched pages: a saved copy of the text for every real change. */
import { diffLines } from "diff";
import { readContent } from "./content.js";
import { sha } from "./db.js";
import { CrawlError, toCrawlError } from "./errors.js";
import type { Source, Store } from "./jobs/store.js";
import type { Net } from "./net.js";
import { normalizeUrl, type Pages } from "./pages.js";
import { flat } from "./text.js";

export type Snapshot = {
  id: number;
  url: string;
  hash: string;
  title: string;
  text: string;
  at: number;
};
export type Look = {
  url: string;
  state: "first" | "same" | "changed" | "suspicious";
  now: Snapshot;
  before: Snapshot | null;
};
const KEEP = 20;

export class Watch {
  constructor(
    private readonly store: Store,
    private readonly net: Net,
    private readonly pages: Pages,
  ) {}

  add(raw: string, watched: boolean): Source {
    const url = normalizeUrl(this.net.checkUrl(raw));
    const source = this.store.addSource({
      kind: "page",
      token: url,
      url,
      company: new URL(url).hostname,
      via: "address",
    });
    if (watched && !source.watched) this.store.patchSource(source.id, { watched: 1 });
    return this.store.source(source.id)!;
  }
  stop(raw: string): boolean {
    const source = this.store.sourceFor("page", normalizeUrl(this.net.checkUrl(raw)));
    if (source) this.store.patchSource(source.id, { watched: 0 });
    return Boolean(source?.watched);
  }
  watched(): Source[] {
    return this.store.db
      .prepare("SELECT * FROM sources WHERE kind='page' AND watched=1 ORDER BY added_at")
      .all() as Source[];
  }

  /** The newest saved copies, newest first. */
  saved(url: string, limit = 2): Snapshot[] {
    return this.store.db
      .prepare("SELECT * FROM snapshots WHERE url=? ORDER BY id DESC LIMIT ?")
      .all(url, limit) as Snapshot[];
  }

  /** Reads the page now, compares it with the last copy and saves a change. */
  async look(source: Source): Promise<Look> {
    const started = Date.now();
    try {
      const look = await this.read(source);
      this.store.remember(source, {
        status: look.state === "suspicious" ? "suspicious" : "ok",
        message:
          look.state === "suspicious"
            ? "Most of the page's text is missing. The saved copy was kept."
            : "",
        strategy: "page",
        count: look.now.text.length,
        changed: look.state === "changed" ? 1 : 0,
        ms: Date.now() - started,
      });
      return look;
    } catch (error) {
      const known = toCrawlError(error);
      this.store.remember(source, {
        status: known.code === "needs_user" ? "needs_user" : "failed",
        message: known.message,
        ms: Date.now() - started,
      });
      throw known;
    }
  }

  private async read(source: Source): Promise<Look> {
    const { url } = source;
    const page = await this.pages.load(url, { maxAgeMs: 0 });
    const content = await readContent(page);
    if (!content.markdown)
      throw new CrawlError("unreadable", "The page loaded, but it holds no readable text.");
    const [before = null] = this.saved(url, 1);
    const hash = sha(flat(content.markdown));
    const now = { id: 0, url, hash, title: content.title, text: content.markdown, at: Date.now() };
    if (before?.hash === hash) return { url, state: "same", now, before };
    // A page that lost most of its text is more often broken than edited. The
    // second read in a row that says so is believed.
    const lost = before && now.text.length < before.text.length * 0.2;
    if (lost && source.health !== "suspicious") return { url, state: "suspicious", now, before };
    const { db } = this.store;
    db.prepare(
      "INSERT INTO snapshots(url,hash,title,text,at) VALUES (@url,@hash,@title,@text,@at)",
    ).run(now);
    db.prepare(
      "DELETE FROM snapshots WHERE url=? AND id NOT IN (SELECT id FROM snapshots WHERE url=? ORDER BY id DESC LIMIT ?)",
    ).run(url, url, KEEP);
    return { url, state: before ? "changed" : "first", now, before };
  }
}

/** Lines that were added and removed, in page order. */
export function changes(before: string, after: string): { added: string[]; removed: string[] } {
  const out = { added: [] as string[], removed: [] as string[] };
  for (const part of diffLines(before, after, { ignoreWhitespace: true })) {
    if (!part.added && !part.removed) continue;
    const lines = part.value.split("\n").map((line) => line.trim());
    out[part.added ? "added" : "removed"].push(...lines.filter(Boolean));
  }
  return out;
}
