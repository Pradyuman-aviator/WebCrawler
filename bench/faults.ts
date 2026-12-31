/**
 * Silent failures: every kind of source is read once while it works, then one
 * fault is added and it is read again. A silent failure is an answer of "ok"
 * or "empty", or a closed job, although the jobs are still there.
 *
 *   npx tsx bench/faults.ts
 */
import { listPage, makeBench, someJobs } from "../tests/world.js";
import { saveResult } from "./results.js";

const jobs = someJobs(12);
const words = "We build useful things and would like to meet you soon. ".repeat(6);
type Reply = { status?: number; body?: string; headers?: Record<string, string> };

/** Each source: its list address and what it answers while it works. */
const SOURCES: Record<string, { company: string; list: string; good: string; none: string }> = {
  careers_page: {
    company: "https://acme.test/careers",
    list: "https://acme.test/careers",
    good: listPage(jobs),
    none: listPage([]),
  },
  json_ld: {
    company: "https://acme.test/jobs",
    list: "https://acme.test/jobs",
    good: `<html><body><h1>Jobs</h1><p>${words}</p>${jobs
      .map(
        (job) =>
          `<script type="application/ld+json">${JSON.stringify({ "@type": "JobPosting", title: job.title, url: `https://acme.test/jobs/${job.id}`, hiringOrganization: { name: "Acme" }, description: words, jobLocation: { address: { addressLocality: job.place } } })}</script>`,
      )
      .join("")}</body></html>`,
    none: `<html><body><h1>Jobs</h1><p>${words}</p></body></html>`,
  },
  greenhouse: {
    company: "https://boards.greenhouse.io/acme",
    list: "https://boards-api.greenhouse.io/v1/boards/acme/jobs",
    good: JSON.stringify({
      jobs: jobs.map((job, i) => ({
        id: 100 + i,
        title: job.title,
        location: { name: job.place },
        absolute_url: `https://boards.greenhouse.io/acme/jobs/${100 + i}`,
        content: `<p>${words}</p>`,
      })),
    }),
    none: JSON.stringify({ jobs: [] }),
  },
  lever: {
    company: "https://jobs.lever.co/acme",
    list: "https://api.lever.co/v0/postings/acme",
    good: JSON.stringify(
      jobs.map((job) => ({
        id: job.id,
        text: job.title,
        categories: { location: job.place },
        hostedUrl: `https://jobs.lever.co/acme/${job.id}`,
        applyUrl: `https://jobs.lever.co/acme/${job.id}/apply`,
        descriptionPlain: words,
        createdAt: 1_760_000_000_000,
      })),
    ),
    none: "[]",
  },
  ashby: {
    company: "https://jobs.ashbyhq.com/acme",
    list: "https://api.ashbyhq.com/posting-api/job-board/acme",
    good: JSON.stringify({
      jobs: jobs.map((job) => ({
        id: job.id,
        title: job.title,
        location: job.place,
        jobUrl: `https://jobs.ashbyhq.com/acme/${job.id}`,
        applyUrl: `https://jobs.ashbyhq.com/acme/${job.id}/application`,
        descriptionPlain: words,
        isListed: true,
      })),
    }),
    none: JSON.stringify({ jobs: [] }),
  },
};

const html = (body: string) => `<html><head><title>Acme</title></head><body>${body}</body></html>`;
const FAULTS: Record<string, (source: (typeof SOURCES)[string]) => Reply> = {
  server_error: () => ({ status: 500, body: "oops" }),
  unavailable: () => ({ status: 503, body: html("Back soon") }),
  refused: () => ({ status: 403, body: "no" }),
  too_many_requests: () => ({ status: 429, headers: { "retry-after": "120" } }),
  gone: () => ({ status: 404, body: "missing" }),
  empty_answer: () => ({ body: "" }),
  empty_list: (source) => ({ body: source.none }),
  half_an_answer: (source) => ({ body: source.good.slice(0, source.good.length / 3) }),
  most_jobs_missing: (source) => {
    const cut = JSON.parse(source.good.startsWith("<") ? "null" : source.good);
    if (Array.isArray(cut)) return { body: JSON.stringify(cut.slice(0, 2)) };
    if (cut) return { body: JSON.stringify({ jobs: cut.jobs.slice(0, 2) }) };
    return { body: source.good.includes("ld+json") ? source.none : listPage(jobs.slice(0, 2)) };
  },
  human_check: () => ({
    body: html(
      '<title>Just a moment...</title><script src="https://challenges.cloudflare.com/x.js"></script>Verify you are human',
    ),
  }),
  sign_in: () => ({
    body: html('<h1>Sign in</h1><form><input type="password"><button>Sign in</button></form>'),
  }),
  error_page_with_200: () => ({ body: html(`<h1>Something went wrong</h1><p>${words}</p>`) }),
  other_page_with_200: () => ({
    body: html(`<h1>Our story</h1><p>${words.repeat(3)}</p><a href="/blog">Blog</a>`),
  }),
  redirect_loop: (source) => ({ status: 302, headers: { location: source.list } }),
  cookie_wall: () => ({
    body: html("<h1>Before you continue</h1><p>We value your privacy. Accept all cookies.</p>"),
  }),
};

const rows: Array<{ source: string; fault: string; status: string; silent: boolean }> = [];
for (const [name, source] of Object.entries(SOURCES))
  for (const [fault, make] of Object.entries(FAULTS)) {
    const bench = await makeBench({ env: { WEBCRAWLER_BROWSER: "off" } });
    bench.world.set(source.list, source.good);
    const first = await bench.call("find_jobs", { company: source.company });
    if (first.total !== jobs.length) throw new Error(`${name} did not work: ${first.message}`);
    // Two reads in a row: one odd answer must not close jobs, nor must a second.
    let status = "";
    bench.world.set(source.list, make(source));
    for (let i = 0; i < 2; i += 1) {
      bench.app.db.exec("UPDATE sources SET last_success_at=1; UPDATE pages SET fetched_at=1");
      status = (await bench.call("find_jobs", { company: source.company })).status;
      const { closed } = bench.app.db
        .prepare("SELECT COUNT(*) closed FROM jobs WHERE state='closed'")
        .get() as { closed: number };
      const silent = status === "ok" || status === "empty" || closed > 0;
      if (i === 0 || silent) rows.push({ source: name, fault, status, silent });
    }
    await bench.close();
  }
// The same faults on the very first read, when there is no memory to compare
// with. A short or empty list looks the same as the truth then, so not those.
const cold = Object.keys(FAULTS).filter((name) => !/empty_list|most_jobs/.test(name));
for (const [name, source] of Object.entries(SOURCES))
  for (const fault of cold) {
    const bench = await makeBench({ env: { WEBCRAWLER_BROWSER: "off" } });
    bench.world.set(source.list, FAULTS[fault]!(source));
    const { status } = await bench.call("find_jobs", { company: source.company });
    const silent = status === "ok" || status === "empty";
    rows.push({ source: `${name} (first read)`, fault, status, silent });
    await bench.close();
  }
const silent = rows.filter((row) => row.silent);
for (const row of silent) console.log("SILENT", row);
saveResult("silent_failures", {
  sources: Object.keys(SOURCES),
  faults: Object.keys(FAULTS),
  cases: Object.keys(SOURCES).length * (Object.keys(FAULTS).length + cold.length),
  silent: silent.length,
  answers: Object.fromEntries(
    [...new Set(rows.map((row) => row.status))].map((status) => [
      status,
      rows.filter((row) => row.status === status).length,
    ]),
  ),
});
