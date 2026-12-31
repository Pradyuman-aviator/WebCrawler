/** Recognises job addresses, so one posting keeps one identity. */
import type { BoardKind } from "./types.js";

export type JobAddress = {
  key: string;
  url: string;
  board: { kind: BoardKind; token: string } | null;
  jobId: string | null;
};

const TRACKING =
  /^(utm_.*|ref|refid|referrer|source|src|gh_src|lever-source.*|lever-origin|fbclid|gclid|trk|trackingid|mc_[ce]id|igshid|_hs.*)$/i;

/** Drops tracking parameters and keeps the ones that name the job. */
export function canonicalUrl(raw: string): string {
  const url = new URL(raw.trim());
  if (!/^#[!/]|job|req/i.test(url.hash)) url.hash = "";
  for (const name of [...url.searchParams.keys()])
    if (TRACKING.test(name)) url.searchParams.delete(name);
  url.searchParams.sort();
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.toString();
}

export function readJobAddress(raw: string): JobAddress {
  const url = new URL(canonicalUrl(raw));
  const host = url.hostname.replace(/^www\./, "");
  const parts = url.pathname.split("/").filter(Boolean).map(decode);
  const make = (kind: BoardKind, token: string, jobId: string | null): JobAddress => ({
    key: jobId ? `${kind}:${token}:${jobId}` : `url:${identity(url)}`,
    url: url.toString(),
    board: { kind, token },
    jobId,
  });

  if (/^(job-boards|boards)(\.eu)?\.greenhouse\.io$/.test(host)) {
    const embedded = url.searchParams.get("for");
    const token = embedded ?? (parts[0] === "embed" ? undefined : parts[0]);
    const id = url.searchParams.get("token") ?? (parts[1] === "jobs" ? (parts[2] ?? null) : null);
    if (token) return make("greenhouse", token.toLowerCase(), id);
  }
  if (host === "boards-api.greenhouse.io" && parts[1] === "boards" && parts[2])
    return make("greenhouse", parts[2].toLowerCase(), parts[4] ?? null);
  if (/^jobs(\.eu)?\.lever\.co$/.test(host) && parts[0])
    return make(
      "lever",
      `${host.includes(".eu.") ? "eu/" : ""}${parts[0].toLowerCase()}`,
      parts[1] ?? null,
    );
  if (host === "jobs.ashbyhq.com" && parts[0])
    return make("ashby", parts[0].toLowerCase(), parts[1] ?? null);
  const workday = host.match(/^([\w-]+)\.(wd\d+)\.myworkdayjobs\.com$/);
  if (workday) {
    // /en-US/Site/job/Place/Title_ID, with the language part optional.
    const rest = /^[a-z]{2}-[A-Z]{2}$/.test(parts[0] ?? "") ? parts.slice(1) : parts;
    const at = rest.findIndex((part) => part === "job" || part === "details");
    if (rest[0] && rest[0] !== "wday")
      return make(
        "workday",
        `${workday[1]}/${workday[2]}/${rest[0]}`,
        at > 0 ? (rest.at(-1)?.match(/_([^_]+)$/)?.[1] ?? rest.at(-1) ?? null) : null,
      );
  }
  const named = ["gh_jid", "jobId", "jobid", "job_id", "reqId", "req", "id"];
  return {
    key: `url:${identity(url)}`,
    url: url.toString(),
    board: null,
    jobId: named.map((name) => url.searchParams.get(name)).find(Boolean) ?? null,
  };
}

/** http and https, and www or not, name the same posting. */
const identity = (url: URL) =>
  `${url.host.replace(/^www\./, "")}${url.pathname}${url.search}${url.hash}`;

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The public page that lists a board's jobs. */
export function boardUrl(kind: BoardKind, token: string): string {
  if (kind === "greenhouse") return `https://job-boards.greenhouse.io/${token}`;
  if (kind === "lever")
    return token.startsWith("eu/")
      ? `https://jobs.eu.lever.co/${token.slice(3)}`
      : `https://jobs.lever.co/${token}`;
  if (kind === "ashby") return `https://jobs.ashbyhq.com/${encodeURIComponent(token)}`;
  const [tenant, server, site] = token.split("/");
  return `https://${tenant}.${server}.myworkdayjobs.com/${site}`;
}
