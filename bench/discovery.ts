/**
 * Job discovery on live career sites. The employer's own feed is the truth.
 *
 *   npx tsx bench/discovery.ts website dev|test   from the company's website alone, as a caller would
 *   npx tsx bench/discovery.ts rules dev|test     learned rules only, on the board's HTML, feed not used
 *
 * One request a second per host, and robots.txt is obeyed.
 */
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { readJobAddress } from "../src/jobs/address.js";
import { feedFor } from "../src/jobs/feeds.js";
import type { BoardKind, RawJob } from "../src/jobs/types.js";
import { flat } from "../src/text.js";
import { connect } from "../tests/world.js";
import { saveResult } from "./results.js";

type Employer = [BoardKind, string, string];
/** Looked at while fixing misses. */
const DEV: Employer[] = [
  ["greenhouse", "gitlab", "about.gitlab.com"],
  ["greenhouse", "razorpaysoftwareprivatelimited", "razorpay.com"],
  ["greenhouse", "inmobi", "www.inmobi.com"],
  ["greenhouse", "hackerrank", "www.hackerrank.com"],
  ["greenhouse", "groww", "groww.in"],
  ["greenhouse", "druva", "www.druva.com"],
  ["lever", "meesho", "www.meesho.io"],
  ["lever", "cred", "cred.club"],
  ["lever", "mindtickle", "www.mindtickle.com"],
  ["ashby", "sarvam", "www.sarvam.ai"],
  ["ashby", "plane", "plane.so"],
  ["ashby", "signoz", "signoz.io"],
];
/** Chosen before the first run and not used for any fix. */
const TEST: Employer[] = [
  ["greenhouse", "okta", "www.okta.com"],
  ["greenhouse", "stripe", "stripe.com"],
  ["greenhouse", "rubrik", "www.rubrik.com"],
  ["greenhouse", "zenoti", "www.zenoti.com"],
  ["greenhouse", "cloudsek", "www.cloudsek.com"],
  ["greenhouse", "truefoundry", "www.truefoundry.com"],
  ["lever", "paytm", "paytm.com"],
  ["lever", "hevodata", "hevodata.com"],
  ["lever", "porter", "porter.in"],
  ["ashby", "atlan", "atlan.com"],
  ["ashby", "spotdraft", "www.spotdraft.com"],
  ["ashby", "composio", "composio.dev"],
];
const set = process.argv[3] === "test" ? "test" : "dev";
const mode = process.argv[2] === "rules" ? "rules" : "website";
const app = createApp(loadConfig({ ...process.env, WEBCRAWLER_DATA_DIR: ":memory:" }));
const { call, close } = await connect(app);

type Row = { employer: string; truth: number; found: number; extra: number; answer: string };
const rows = await Promise.all((set === "test" ? TEST : DEV).map(measure));
for (const row of rows) console.log(JSON.stringify(row));

const open = rows.filter((row) => row.truth > 0);
const sum = (pick: (row: Row) => number) => open.reduce((total, row) => total + pick(row), 0);
saveResult(`discovery_${mode}_${set}`, {
  employers: open.length,
  jobs: sum((row) => row.truth),
  found: sum((row) => row.found),
  recall: Math.round((sum((row) => row.found) / sum((row) => row.truth)) * 1000) / 1000,
  mean_recall_per_employer:
    Math.round((sum((row) => row.found / row.truth) / open.length) * 1000) / 1000,
  not_in_the_feed: sum((row) => row.extra),
  misses: open
    .filter((row) => row.found < row.truth)
    .map((row) => `${row.employer}: ${row.found} of ${row.truth} (${row.answer})`),
});
await close();
await app.close();

async function measure([kind, token, website]: Employer): Promise<Row> {
  let truth: RawJob[] = [];
  let answer = "";
  let found: Array<{ title: string; url: string }> = [];
  try {
    truth = (await feedFor(kind).list(app.net, token, { max: 2000 })).jobs;
    if (mode === "rules") {
      const source = app.jobs.addBoard(kind, token, token, "benchmark");
      const page = await app.pages.load(app.jobs.boardAddress({ kind, token }));
      // Callers always get the feed when there is one.
      const read = await app.jobs.readLearned(source, page);
      answer = read ? `${read.strategy}, complete: ${read.listing.complete}` : "no list recognised";
      found = read?.listing.jobs ?? [];
    } else {
      const page = await call("find_career_page", { website });
      answer = page.careers_url ?? page.message;
      if (page.careers_url) {
        const list = await call("find_jobs", { company: page.careers_url, limit: 1 });
        const [source] = list.sources ?? [];
        answer += ` -> ${source?.url} ${list.status}: ${source?.message ?? list.message}`;
        found = app.db
          .prepare(
            "SELECT j.title, j.url FROM jobs j JOIN sources s ON s.id=j.source_id WHERE s.url=?",
          )
          .all(source?.url ?? "") as typeof found;
      }
    }
  } catch (error) {
    answer += ` ${(error as Error).message}`;
  }
  // The same posting has the same number, on the board and on the website.
  const idOf = (url: string) => readJobAddress(url).jobId ?? url;
  const left = new Map(truth.map((job) => [job.jobId ?? job.url, job]));
  let hits = 0;
  let extra = 0;
  for (const job of found) {
    const id = left.has(idOf(job.url))
      ? idOf(job.url)
      : [...left].find(([, other]) => flat(other.title) === flat(job.title))?.[0];
    if (id && left.delete(id)) hits += 1;
    else extra += 1;
  }
  return { employer: website, truth: truth.length, found: hits, extra, answer };
}
