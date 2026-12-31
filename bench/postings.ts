/**
 * How well single postings are read, compared and judged. See README.md.
 *
 *   npx tsx bench/postings.ts [--show]
 */
import { readFileSync } from "node:fs";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { compare, type Listed } from "../src/jobs/duplicates.js";
import { checkEligibility, type Person } from "../src/jobs/eligibility.js";
import { readFacts } from "../src/jobs/facts.js";
import { FakeModel } from "../tests/world.js";
import { saveResult } from "./results.js";
import { type Posting, snapshot } from "./snapshot.js";

const show = process.argv.includes("--show");
const { postings, pages } = await snapshot();
const later = (await snapshot("second")).postings;
const byId = new Map(postings.map((posting) => [posting.id, posting]));
type Label = { years: number | null; pay: [number, number] | null };
const labels: Record<"first" | "second", Record<string, Label>> = JSON.parse(
  readFileSync(new URL("./labels.json", import.meta.url), "utf8"),
);
const percent = (part: number, all: number) => Math.round((part / all) * 1000) / 10;
const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}.]+/gu, " ")
    .trim();
const settings = loadConfig({
  WEBCRAWLER_DATA_DIR: ":memory:",
  WEBCRAWLER_BROWSER: "off",
  WEBCRAWLER_MODEL_ENABLED: "0",
});

// 1. Required fields. Title, company, place and date are read from the public
// page and compared with the employer's feed. A page the program answers from
// that same feed proves nothing, so it is left out. Experience and pay are
// compared with labels made by hand before the program's answer was seen. The
// first set was used to improve the patterns; the second was not.
type Read = Awaited<ReturnType<ReturnType<typeof createApp>["jobs"]["fromPage"]>>;
type Score = { right: number; unknown: number; wrong: number };
const app = createApp(settings);
const reads = new Map<string, Read>();
const pageFields: Record<string, Score> = {};
const prose: Record<string, Score> = {};
for (const [id, page] of Object.entries(pages)) {
  const read = await app.jobs.fromPage(page, null);
  reads.set(id, read);
  if (read.strategy.startsWith("api:")) continue;
  const truth = byId.get(id)!;
  const { title, company, location, posted_at } = read.fields;
  const day = (value: unknown) => Date.parse(String(value).slice(0, 10)) / 86_400_000;
  const city = plain(truth.location.split(/[,;]| or /)[0]!);
  const fits = {
    title: plain(String(title?.value)) === plain(truth.title),
    company: plain(String(company?.value)).startsWith(plain(truth.employer).split(" ")[0]!),
    location: plain(String(location?.value)).includes(city),
    posted_at: Math.abs(day(posted_at?.value) - day(truth.postedAt)) <= 1,
  };
  for (const [name, right] of Object.entries(fits))
    mark(pageFields, name, id, read.fields[name]?.value, right, false);
}
for (const [set, all] of Object.entries(labels))
  for (const [id, label] of Object.entries(all)) {
    const posting = byId.get(id)!;
    const facts = readFacts(posting.title, posting.location, posting.description ?? "");
    const years = facts.experience_years?.value;
    const pay = posting.extra.salary ?? facts.salary?.value;
    const range = numbers(String(pay)).slice(0, 2).join();
    mark(
      prose,
      `experience_${set}`,
      id,
      years,
      Number.parseInt(String(years), 10) === label.years,
      label.years === null,
    );
    mark(prose, `pay_${set}`, id, pay, range === label.pay?.join(), label.pay === null);
  }

function mark(
  into: Record<string, Score>,
  name: string,
  id: string,
  value: unknown,
  fits: boolean,
  none: boolean,
) {
  const at = into[name] ?? { right: 0, unknown: 0, wrong: 0 };
  into[name] = at;
  const missing = value === undefined || value === null;
  const result = missing ? (none ? "right" : "unknown") : !none && fits ? "right" : "wrong";
  at[result] += 1;
  if (show && result !== "right") console.log(name, result, id, value);
}
function numbers(text: string): number[] {
  return [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k)?/gi)].map(
    ([, number, k]) => Number(number!.replace(/,/g, "")) * (k ? 1000 : 1),
  );
}
const share = (scores: Score[]) => {
  const count = (pick: (score: Score) => number) => scores.reduce((sum, at) => sum + pick(at), 0);
  const right = count((at) => at.right);
  const wrong = count((at) => at.wrong);
  return {
    checks: right + wrong + count((at) => at.unknown),
    percent_right: percent(right, right + wrong + count((at) => at.unknown)),
    wrong,
  };
};
saveResult("field_accuracy", {
  pages_not_read_from_the_feed:
    pageFields.title!.right + pageFields.title!.unknown + pageFields.title!.wrong,
  page_fields: { ...share(Object.values(pageFields)), ...pageFields },
  first_labels: share([prose.experience_first!, prose.pay_first!]),
  second_labels: share([prose.experience_second!, prose.pay_second!]),
  ...prose,
});

// 2. Duplicates: the page's version against the feed's version of one job, and
// every pair of different jobs of one employer. First as they are listed, then
// with addresses and numbers hidden, so only what the postings say can decide.
const hide = (job: Listed, n: number): Listed => ({
  ...job,
  url: `https://copy-${n}.example/jobs/${n}`,
  applyUrl: `https://copy-${n}.example/jobs/${n}`,
  requisition: null,
});
const listed = (job: Posting): Listed => ({
  ...job,
  company: job.employer,
  description: job.description ?? "",
});
type Pair = { same: number; review: number; different: number };
const compareAll = (hidden: boolean) => {
  const same_job: Pair = { same: 0, review: 0, different: 0 };
  const other_job: Pair = { same: 0, review: 0, different: 0 };
  const judge = (a: Listed, b: Listed) =>
    (hidden ? compare(hide(a, 1), hide(b, 2)) : compare(a, b)).result;
  for (const [id, { job, description }] of reads)
    same_job[judge({ ...job, applyUrl: job.apply_url, description }, listed(byId.get(id)!))] += 1;
  let twins = 0;
  postings.forEach((a, i) => {
    for (const b of postings.slice(i + 1)) {
      if (a.employer !== b.employer) continue;
      const result = judge(listed(a), listed(b));
      other_job[result] += 1;
      if (result !== "same") continue;
      const twin = plain(a.title) === plain(b.title) && plain(a.location) === plain(b.location);
      if (twin) twins += 1;
      if (show)
        console.log("same", twin ? "(twin)" : "", a.title, a.location, "|", b.title, b.location);
    }
  });
  return {
    same_job,
    other_job,
    wrong_merges_with_equal_title_and_place: twins,
    precision_percent: percent(same_job.same, same_job.same + other_job.same),
    recall_percent: percent(same_job.same, reads.size),
  };
};
// The second set has no pages, so it only shows wrong merges.
const merged: string[] = [];
let pairs = 0;
later.forEach((a, i) => {
  for (const b of later.slice(i + 1)) {
    if (a.employer !== b.employer) continue;
    pairs += 1;
    if (compare(listed(a), listed(b)).result === "same")
      merged.push(`${a.title}, ${a.location} | ${b.title}, ${b.location}`);
  }
});
if (show) for (const pair of merged) console.log("same second", pair);
saveResult("duplicates", {
  second_set: { pairs_of_different_jobs: pairs, wrong_merges: merged.length },
  as_listed: compareAll(false),
  addresses_and_numbers_hidden: compareAll(true),
});

// 3. Eligibility: made-up people. Every "fails" is printed with --show, and
// the share of wrong ones is counted by hand.
const PEOPLE: Record<string, Person> = {
  student: {
    graduation_year: 2028,
    branch: "Computer Science",
    cgpa: 8,
    experience_years: 0,
    country: "India",
    city: "Pune",
    can_relocate: true,
    needs_visa: true,
  },
  junior: {
    graduation_year: 2025,
    branch: "Mechanical Engineering",
    experience_years: 1,
    country: "India",
    city: "Bengaluru",
    can_relocate: false,
    needs_visa: false,
  },
  senior: {
    graduation_year: 2015,
    branch: "Electronics",
    experience_years: 11,
    country: "United States",
    city: "Seattle",
    can_relocate: true,
    needs_visa: false,
  },
};
const judgeAll = (set: Posting[], label: string) => {
  const verdicts: Record<string, number> = {};
  const fails = new Map<string, string>();
  for (const posting of set)
    for (const [name, person] of Object.entries(PEOPLE)) {
      const { verdict, checks } = checkEligibility(
        {
          title: posting.title,
          location: posting.location,
          description: posting.description ?? "",
          deadline: posting.deadlineAt,
        },
        person,
      );
      verdicts[verdict] = (verdicts[verdict] ?? 0) + 1;
      for (const check of checks.filter((item) => item.result === "fails"))
        fails.set(
          `${posting.id} ${check.name} ${check.detail}`,
          `${name} | ${posting.title} | ${check.detail} | ${check.evidence}`,
        );
    }
  if (show) for (const reason of fails.values()) console.log("FAILS", label, reason);
  return { postings: set.length, people: 3, verdicts, fails: fails.size };
};
saveResult("eligibility", {
  first: judgeAll(postings, "first"),
  second: judgeAll(later, "second"),
});

// 4. Unsupported claims: every value must have a quote that is in the source,
// and the quote must hold the value's numbers. The checker shares no code with
// the program. A model that lies is added in the second round.
const liar = new FakeModel(({ page }) => {
  const line = page.split("\n").find((text) => text.length > 30) ?? page;
  const made = { value: "7 years at 99% in 2031", quote: "This sentence is on no page." };
  const names = [
    "experience_years",
    "graduation_batch",
    "education",
    "minimum_marks",
    "stipend",
    "start_date",
    "duration",
    "deadline",
    "work_authorization",
  ];
  return Object.fromEntries(
    names.map((name, i) => [name, i % 2 ? made : { ...made, quote: line }]),
  );
});
const lied = createApp(settings, { model: liar });
let claims = 0;
const unsupported: string[] = [];
const check = (id: string, text: string, name: string, value: unknown, quote: string | null) => {
  claims += 1;
  const said = plain(quote ?? "");
  const words = "zero one two three four five six seven eight nine ten".split(" ");
  const digits = (String(value).match(/\d+/g) ?? []).filter(
    (d) => !said.split(" ").includes(words[Number(d)]!),
  );
  const pay = name === "salary" || name === "stipend";
  if (
    !said ||
    !plain(text).includes(said) ||
    (!pay && value !== "0+" && !digits.every((d) => said.includes(d)))
  )
    unsupported.push(`${id} ${name}: ${value} <- ${quote}`);
};
for (const posting of postings)
  for (const [name, fact] of Object.entries(
    readFacts(posting.title, posting.location, posting.description ?? ""),
  ))
    check(
      posting.id,
      `${posting.location}\n${posting.title}\n${posting.description}`,
      name,
      fact.value,
      fact.evidence,
    );
for (const [id, page] of Object.entries(pages)) {
  const { fields, description, job } = await lied.jobs.fromPage(page, null);
  for (const [name, field] of Object.entries(fields)) {
    if (field.value === null) continue;
    // A field given as data is its own quote; the name of a board is no quote.
    if (
      field.method === "json_ld" ||
      field.method === "api" ||
      field.evidence?.startsWith("Name of the job board")
    )
      continue;
    check(
      id,
      `${job.location}\n${job.title}\n${description}\n${page.body}`,
      name,
      field.value,
      field.evidence,
    );
  }
}
for (const line of unsupported) console.log("UNSUPPORTED", line);
saveResult("unsupported_claims", {
  postings: postings.length,
  pages: reads.size,
  questions_to_a_lying_model: liar.asked.length,
  claims,
  unsupported: unsupported.length,
});
await Promise.all([app.close(), lied.close()]);
