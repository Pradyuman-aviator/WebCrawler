import { afterEach, describe, expect, it } from "vitest";
import { interval } from "../src/schedule.js";
import { type Bench, listPage, makeBench, someJobs } from "./world.js";

let bench: Bench;
afterEach(() => bench?.close());
const HOUR = 3_600_000;
const list = "https://acme.test/careers";
/** Makes every saved copy old, as if time had passed. */
const again = () =>
  bench.app.db.exec("UPDATE sources SET last_success_at=1; UPDATE pages SET fetched_at=1");

describe("how often a source is read", () => {
  const source = { priority: "normal", failures_in_row: 0, health: "ok" as const };
  it.each([
    ["a priority company", { ...source, priority: "high" }, { perDay: 0, count: 3 }, 0.75],
    ["an active startup", source, { perDay: 1, count: 30 }, 3],
    ["a normal company", source, { perDay: 0.2, count: 10 }, 8],
    ["a rarely updated page", source, { perDay: 0.01, count: 2 }, 24],
    ["an inactive company", source, { perDay: 0, count: 0 }, 168],
    [
      "an odd result",
      { ...source, health: "suspicious" as const, failures_in_row: 1 },
      { perDay: 0, count: 5 },
      1,
    ],
    [
      "a source that keeps failing",
      { ...source, health: "failed" as const, failures_in_row: 6 },
      { perDay: 1, count: 5 },
      32,
    ],
  ])("%s", (_, row, activity, hours) => expect(interval(row, activity) / HOUR).toBe(hours));
});

describe("the scheduler", () => {
  it("reads only watched sources that are due, once, and goes on after a failure", async () => {
    bench = await makeBench();
    const { app, world } = bench;
    world.set(list, listPage(someJobs(5)));
    world.set(
      "https://news.test/",
      `<html><body><main><h1>News</h1><p>${"Plain words for a page that is watched. ".repeat(8)}</p></main></body></html>`,
    );
    await bench.call("monitor_company", { company: list });
    await bench.call("monitor_company", { company: "https://down.test/jobs" });
    await bench.call("monitor", { url: "https://news.test/" });
    expect(await app.scheduler.tick()).toBe(0);
    app.db.exec("UPDATE sources SET next_check_at=0; UPDATE pages SET fetched_at=1");
    world.seen.length = 0;
    // Two servers on one database must not both read a source.
    const counts = await Promise.all([app.scheduler.tick(), app.scheduler.tick()]);
    expect(counts.reduce((a, b) => a + b)).toBe(3);
    expect(world.seen.filter((line) => line === `GET ${list}`)).toHaveLength(1);
    const { watched } = await bench.call("monitor_company");
    expect(watched.map((row: { status: string }) => row.status).sort()).toEqual(["failed", "ok"]);
    expect(await app.scheduler.tick()).toBe(0);
  });
});

describe("monitor_company", () => {
  it("tells only what is new, changed or closed since the last call", async () => {
    bench = await makeBench();
    bench.world.set(list, listPage(someJobs(8)));
    expect(await bench.call("monitor_company", { company: list })).toMatchObject({
      status: "ok",
      since: null,
    });
    again();
    expect(await bench.call("monitor_company", { company: list })).toMatchObject({
      status: "empty",
      total: 0,
    });
    const [gone, moved, ...rest] = someJobs(9);
    bench.world.set(list, listPage([{ ...moved!, place: "Chennai" }, ...rest]));
    again();
    const first = await bench.call("monitor_company", { company: list });
    expect(
      first.events
        .map((row: { event: string; title: string }) => `${row.event} ${row.title}`)
        .sort(),
    ).toEqual([`changed ${moved!.title}`, `new ${rest.at(-1)!.title}`]);
    again();
    // One miss is not enough to call a job closed.
    const second = await bench.call("monitor_company", { company: list });
    expect(second.events).toMatchObject([{ event: "closed", title: gone!.title }]);
  });

  it("does not say 'nothing new' when the source could not be read", async () => {
    bench = await makeBench();
    bench.world.set(list, listPage(someJobs(8)));
    await bench.call("monitor_company", { company: list });
    again();
    bench.world.set(list, { status: 500 });
    const result = await bench.call("monitor_company", { company: list });
    expect(result).toMatchObject({ status: "failed", total: 0 });
    expect(result.message).toContain("as far as could be read");
  });
});

describe("site_memory", () => {
  it("shows rule versions after a layout change and puts an old one back", async () => {
    bench = await makeBench();
    bench.world.set(list, listPage(someJobs(8)));
    await bench.call("find_jobs", { company: list });
    bench.world.set(list, listPage(someJobs(8), "table"));
    again();
    await bench.call("find_jobs", { company: list });
    const memory = await bench.call("site_memory", { company: list });
    expect(memory.source).toMatchObject({ kind: "site", read_with: "learned:html", usual_jobs: 8 });
    expect(memory.rule_versions).toMatchObject([
      { version: 2, state: "active" },
      { version: 1, state: "retired" },
    ]);
    const back = await bench.call("site_memory", { company: list, use_version: 1 });
    expect(back.rule_versions).toMatchObject([
      { version: 2, state: "retired" },
      { version: 1, state: "active" },
    ]);
    expect(await bench.call("site_memory", { company: "Nobody" })).toMatchObject({
      error: "not_found",
    });
  });
});

const hn = "https://hn.algolia.com/api/v1";
const thread = () => {
  bench.world.set(
    `${hn}/search_by_date`,
    JSON.stringify({
      hits: [
        {
          objectID: "9",
          title: "Ask HN: Who wants to be hired? (May)",
          created_at: "2026-05-01T00:00:00Z",
        },
        {
          objectID: "7",
          title: "Ask HN: Who is hiring? (May)",
          created_at: "2026-05-01T00:00:00Z",
        },
      ],
    }),
  );
  bench.world.set(
    `${hn}/search`,
    JSON.stringify({
      hits: [
        {
          objectID: "71",
          parent_id: 7,
          author: "ada",
          created_at: "2026-05-02T00:00:00Z",
          comment_text:
            'Beta Pay (<a href="https://beta.test/careers/python">https://beta.test/car...</a>) | Python Engineer | Remote (India) | Full-time<p>We build payments in python. Write to jobs@beta.test or ada [at] beta.test',
        },
        {
          objectID: "72",
          parent_id: 71,
          author: "bob",
          created_at: "2026-05-02T00:00:00Z",
          comment_text: "Is python | remote ok?",
        },
      ],
    }),
  );
};
describe("discover_companies and find_referral_leads", () => {
  it("lists hiring companies with their source and no e-mail address", async () => {
    bench = await makeBench();
    thread();
    bench.world.set(
      "https://yc-oss.github.io/api/companies/hiring.json",
      JSON.stringify([
        {
          name: "Gamma",
          one_liner: "Python tools",
          all_locations: "Bengaluru, India",
          website: "https://gamma.test",
          url: "https://yc.test/gamma",
        },
        {
          name: "Delta",
          one_liner: "Python tools",
          all_locations: "Austin, TX, USA",
          website: "https://delta.test",
          url: "https://yc.test/delta",
        },
      ]),
    );
    const result = await bench.call("discover_companies", { query: "python", location: "India" });
    expect(result.status).toBe("ok");
    expect(result.companies).toMatchObject([
      { company: "Gamma", website: "https://gamma.test" },
      { company: "Beta Pay", website: "https://beta.test/careers/python" },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/@beta|\[at\]/);
  });

  it("says which list could not be read", async () => {
    bench = await makeBench();
    thread();
    const result = await bench.call("discover_companies", { query: "python" });
    expect(result).toMatchObject({ status: "partial", total: 1 });
    expect(result.message).toContain("Y Combinator");
  });

  it("finds public people of the right organisation only, and writes to nobody", async () => {
    bench = await makeBench();
    thread();
    const api = "https://api.github.com";
    bench.world.set(
      `${api}/search/users`,
      JSON.stringify({ items: [{ login: "betapaying" }, { login: "beta-pay" }] }),
    );
    bench.world.set(
      `${api}/orgs/betapaying`,
      JSON.stringify({ login: "betapaying", name: "Something Else", html_url: "x" }),
    );
    bench.world.set(
      `${api}/orgs/beta-pay`,
      JSON.stringify({
        login: "beta-pay",
        name: "Beta Pay",
        html_url: "x",
        blog: "https://beta.test",
      }),
    );
    bench.world.set(`${api}/orgs/beta-pay/public_members`, JSON.stringify([{ login: "cleo" }]));
    bench.world.set(
      `${api}/users/cleo`,
      JSON.stringify({
        login: "cleo",
        name: "Cleo",
        bio: "Backend at Beta Pay cleo@beta.test",
        html_url: "https://github.com/cleo",
      }),
    );
    const result = await bench.call("find_referral_leads", {
      company: "Beta Pay",
      role: "backend",
    });
    expect(result.leads).toMatchObject([
      { name: "Cleo", url: "https://github.com/cleo", source: "GitHub" },
      { name: "ada", source: "Hacker News" },
    ]);
    expect(JSON.stringify(result)).not.toContain("@");
    expect(bench.world.seen.every((line) => line.startsWith("GET "))).toBe(true);
  });
});
