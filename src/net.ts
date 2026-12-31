/**
 * The only way out to the web. Every request passes the same checks: public
 * addresses only, robots.txt, a pause per host, a size limit, and no cookies.
 */
import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { IHttpClient } from "@crawlee/types";
import { RobotsTxtFile } from "@crawlee/utils";
import { decodeBuffer } from "encoding-sniffer";
import { Agent, type Dispatcher, fetch } from "undici";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { CrawlError, toCrawlError } from "./errors.js";

export const USER_AGENT = "WebCrawler/0.1 (self-hosted; obeys robots.txt)";
const ROBOTS_NAME = "WebCrawler";
const DAY = 86_400_000;
const MAX_BYTES = 25 * 1024 * 1024;
/** Longer waits are reported instead of holding the caller. */
const MAX_WAIT = 45_000;

const blocked = new BlockList();
for (const range of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
]) {
  const [address, bits] = range.split("/") as [string, string];
  blocked.addSubnet(address, Number(bits), "ipv4");
}
for (const range of [
  "::/127",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "2001:db8::/32",
  "2002::/16",
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
]) {
  const [address, bits] = range.split("/") as [string, string];
  blocked.addSubnet(address, Number(bits), "ipv6");
}

/** BlockList also applies the IPv4 ranges to IPv4-mapped IPv6 addresses. */
export const isPrivateAddress = (address: string): boolean => {
  const family = isIP(address);
  return family === 0 || blocked.check(address, family === 6 ? "ipv6" : "ipv4");
};

export const bareHost = (url: URL) => url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");

export type Fetched = {
  url: string;
  status: number;
  type: string;
  body: string;
  bytes: Buffer;
  etag: string | null;
  modified: string | null;
  ms: number;
};
export type FetchOptions = {
  method?: "GET" | "POST";
  json?: unknown;
  accept?: string;
  etag?: string | null;
  modified?: string | null;
  timeoutMs?: number;
};

type HostRow = { robots: string | null; robots_at: number | null; robots_state: string | null };

export class Net {
  private readonly agent: Dispatcher;
  private readonly robots = new Map<string, Promise<RobotsTxtFile | null>>();

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    dispatcher?: Dispatcher,
  ) {
    // Checking inside the lookup means the checked address is the one used.
    this.agent =
      dispatcher ??
      new Agent({ connect: { lookup: this.lookup, timeout: 10_000 }, bodyTimeout: 30_000 });
  }

  readonly lookup: LookupFunction = (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, found) => {
      if (error) return callback(error, "", 4);
      if (!this.mayBePrivate(hostname) && found.some((item) => isPrivateAddress(item.address)))
        return callback(privateError(hostname) as unknown as NodeJS.ErrnoException, "", 4);
      const first = found[0];
      if (options.all) return callback(null, found as never);
      return first
        ? callback(null, first.address, first.family)
        : callback(new CrawlError("network", "The host name was not found.") as never, "", 4);
    });
  };

  mayBePrivate(host: string): boolean {
    return this.config.ALLOW_PRIVATE_HOSTS.includes(host);
  }

  /** Throws unless this is a web address that may be public. */
  checkUrl(raw: string | URL): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new CrawlError("invalid_input", `Not a full web address: ${String(raw).slice(0, 200)}`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new CrawlError("invalid_input", "Only http and https addresses are supported.");
    if (url.username || url.password)
      throw new CrawlError(
        "invalid_input",
        "Addresses with a user name or password are not accepted.",
      );
    const host = bareHost(url);
    if (isIP(host) && isPrivateAddress(host) && !this.mayBePrivate(host)) throw privateError(host);
    return url;
  }

  /** Fetches one address. The caller reads the status; pauses and refusals throw. */
  async get(raw: string, options: FetchOptions = {}): Promise<Fetched> {
    let url = this.checkUrl(raw);
    const started = Date.now();
    for (let hop = 0; hop < 8; hop += 1) {
      await this.allow(url);
      const answer = await this.send(url, options);
      if (answer.location) {
        url = this.checkUrl(new URL(answer.location, url));
        continue;
      }
      return { ...answer.page, url: url.toString(), ms: Date.now() - started };
    }
    throw new CrawlError("http_error", "Too many redirects.");
  }

  async json<T>(url: string, options: FetchOptions = {}): Promise<T> {
    const page = await this.get(url, { accept: "application/json", ...options });
    if (page.status === 404 || page.status === 410)
      throw new CrawlError("not_found", `The feed answered ${page.status}.`);
    if (page.status === 401 || page.status === 403)
      throw new CrawlError("forbidden", `The feed answered ${page.status} (access refused).`);
    if (page.status >= 400) throw new CrawlError("http_error", `The feed answered ${page.status}.`);
    try {
      return JSON.parse(page.body) as T;
    } catch {
      throw new CrawlError("unreadable", "The site's feed did not return valid JSON.");
    }
  }

  /** robots.txt first, then this host's turn. Also used by the browser. */
  async allow(url: URL): Promise<void> {
    await this.permit(url);
    await this.turn(url.host);
  }

  /** Throws when robots.txt does not allow the address. */
  async permit(url: URL): Promise<void> {
    const robots = await this.robotsFor(url);
    if (robots && robots.isAllowed(url.toString(), ROBOTS_NAME) === false)
      throw new CrawlError(
        "robots_disallowed",
        `robots.txt on ${url.host} does not allow ${url.pathname}`,
      );
  }

  /** The sitemaps robots.txt names, or the usual address. */
  async sitemaps(url: URL): Promise<string[]> {
    const named = (await this.robotsFor(url))?.getSitemaps() ?? [];
    return named.length ? named : [new URL("/sitemap.xml", url).toString()];
  }

  /** Lets Crawlee's own readers use this same guarded way out. */
  readonly client: IHttpClient = {
    sendRequest: async (request) => {
      const got = await this.get(request.url);
      return new Response(new Uint8Array(got.bytes), {
        status: got.status,
        headers: { "content-type": got.type },
      });
    },
  };

  /** Reserves the next slot in the database, so several servers share it. */
  private async turn(host: string): Promise<void> {
    const now = Date.now();
    const at = this.db
      .transaction(() => {
        this.touch(host);
        const row = this.db
          .prepare("SELECT next_at, delay_ms FROM hosts WHERE host=?")
          .get(host) as {
          next_at: number;
          delay_ms: number;
        };
        const slot = Math.max(row.next_at, now);
        if (slot - now <= MAX_WAIT)
          this.db
            .prepare("UPDATE hosts SET next_at=? WHERE host=?")
            .run(slot + Math.max(row.delay_ms, this.config.HOST_DELAY_MS), host);
        return slot;
      })
      .immediate();
    if (at - now > MAX_WAIT)
      throw new CrawlError(
        "rate_limited",
        `${host} is on a pause for ${Math.ceil((at - now) / 1000)} more seconds.`,
      );
    if (at > now) await new Promise((done) => setTimeout(done, at - now));
  }

  private touch(host: string): void {
    this.db.prepare("INSERT OR IGNORE INTO hosts(host) VALUES (?)").run(host);
  }

  private async send(
    url: URL,
    options: FetchOptions,
    retry = true,
  ): Promise<{ location?: string; page: Omit<Fetched, "url" | "ms"> }> {
    const started = Date.now();
    const again = async () => {
      await new Promise((done) => setTimeout(done, 700 + Math.random() * 600));
      await this.turn(url.host);
      return this.send(url, options, false);
    };
    let status = 0;
    try {
      const response = await fetch(url, {
        method: options.method ?? "GET",
        dispatcher: this.agent,
        redirect: "manual",
        signal: AbortSignal.timeout(options.timeoutMs ?? 25_000),
        body: options.json === undefined ? undefined : JSON.stringify(options.json),
        headers: {
          "user-agent": USER_AGENT,
          accept:
            options.accept ?? "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5",
          "accept-language": "en,*;q=0.5",
          ...(options.json === undefined ? {} : { "content-type": "application/json" }),
          ...(options.etag ? { "if-none-match": options.etag } : {}),
          ...(options.modified ? { "if-modified-since": options.modified } : {}),
        },
      });
      status = response.status;
      const location = response.headers.get("location");
      if (status >= 300 && status < 400 && status !== 304 && location) {
        await response.body?.cancel();
        this.record(url.host, Date.now() - started, true);
        return { location, page: empty(status) };
      }
      const type = response.headers.get("content-type") ?? "";
      const bytes = await readLimited(response as unknown as Response);
      this.record(url.host, Date.now() - started, status < 500);
      if (status === 429 || status === 503) {
        const wait = retryAfter(response.headers.get("retry-after"));
        if (status === 429 || wait) {
          this.pause(url.host, wait ?? 60_000);
          throw new CrawlError("rate_limited", `${url.host} asked for a pause (${status}).`);
        }
      }
      if (status >= 500 && retry) return await again();
      return {
        page: {
          status,
          type,
          body: decode(bytes, type),
          bytes,
          etag: response.headers.get("etag"),
          modified: response.headers.get("last-modified"),
        },
      };
    } catch (error) {
      const known = toCrawlError(error);
      if (!status) this.record(url.host, Date.now() - started, false);
      if (retry && known.code === "network" && !status && options.method !== "POST")
        return await again();
      throw known;
    }
  }

  private pause(host: string, ms: number): void {
    this.db
      .prepare("UPDATE hosts SET next_at=MAX(next_at, ?) WHERE host=?")
      .run(Date.now() + Math.min(ms, DAY), host);
  }

  private record(host: string, ms: number, ok: boolean): void {
    this.touch(host);
    this.db
      .prepare(
        "UPDATE hosts SET requests=requests+1, failures=failures+?, avg_ms=COALESCE(avg_ms*0.8+?*0.2, ?) WHERE host=?",
      )
      .run(ok ? 0 : 1, ms, ms, host);
  }

  private robotsFor(url: URL) {
    const origin = url.origin;
    let known = this.robots.get(origin);
    if (!known) {
      known = this.readRobots(url).catch((error) => {
        this.robots.delete(origin);
        throw error;
      });
      this.robots.set(origin, known);
      setTimeout(() => this.robots.delete(origin), DAY / 24).unref();
    }
    return known;
  }

  /** Follows RFC 9309: missing means allowed, unreachable means not allowed. */
  private async readRobots(url: URL): Promise<RobotsTxtFile | null> {
    const address = `${url.origin}/robots.txt`;
    const key = url.host;
    this.touch(key);
    const row = this.db
      .prepare("SELECT robots, robots_at, robots_state FROM hosts WHERE host=?")
      .get(key) as HostRow;
    const use = (text: string) => {
      const rules = RobotsTxtFile.from(address, text);
      const delay = Math.min((rules.getCrawlDelay(ROBOTS_NAME) ?? 0) * 1000, 30_000);
      this.db.prepare("UPDATE hosts SET delay_ms=? WHERE host=?").run(delay, key);
      return rules;
    };
    if (row.robots_at && row.robots_at > Date.now() - DAY)
      return row.robots_state === "missing" ? null : use(row.robots ?? "");
    let current = new URL(address);
    let answer: Awaited<ReturnType<Net["send"]>> | null = null;
    try {
      for (let hop = 0; hop < 6; hop += 1) {
        await this.turn(current.host);
        answer = await this.send(current, { accept: "text/plain,*/*;q=0.5", timeoutMs: 15_000 });
        if (!answer.location) break;
        current = this.checkUrl(new URL(answer.location, current));
      }
    } catch (error) {
      const known = toCrawlError(error);
      if (known.code === "private_address" || known.code === "network") throw known;
      throw new CrawlError(
        "robots_unreachable",
        `robots.txt on ${key} could not be read (${known.message})`,
      );
    }
    const status = answer?.page.status ?? 0;
    if (status >= 500)
      throw new CrawlError("robots_unreachable", `robots.txt on ${key} answered ${status}`);
    // Some hosts answer with a web page; that is not a rule file.
    const text =
      status >= 200 && status < 300 && !/^\s*</.test(answer!.page.body) ? answer!.page.body : null;
    this.db
      .prepare("UPDATE hosts SET robots=?, robots_at=?, robots_state=? WHERE host=?")
      .run(text, Date.now(), text === null ? "missing" : "read", key);
    return text === null ? null : use(text);
  }
}

const privateError = (host: string) =>
  new CrawlError("private_address", `${host} points to a private or local address.`);

const empty = (status: number) => ({
  status,
  type: "",
  body: "",
  bytes: Buffer.alloc(0),
  etag: null,
  modified: null,
});

function retryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(ms, 1000) : null;
}

async function readLimited(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body)
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_BYTES) throw new CrawlError("too_large", "The page is larger than 25 MB.");
      chunks.push(chunk);
    }
  return Buffer.concat(chunks);
}

function decode(bytes: Buffer, type: string): string {
  const charset = type.match(/charset=["']?([\w-]+)/i)?.[1];
  return decodeBuffer(bytes, {
    ...(charset ? { transportLayerEncodingLabel: charset } : {}),
    defaultEncoding: "utf-8",
  });
}
