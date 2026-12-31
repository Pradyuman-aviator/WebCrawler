import { afterEach, describe, expect, it } from "vitest";
import { type Bench, FakeModel, listPage, makeBench, someJobs } from "./world.js";

let bench: Bench;
afterEach(() => bench?.close());
const PAGE = "https://acme.test/careers";
const read = async () => {
  const source = await bench.app.jobs.resolve(PAGE);
  return bench.app.jobs.read(source);
};
/** Saved copies would hide a change that the test just made. */
const change = (body: string) => {
  bench.world.set(PAGE, body);
  bench.app.db.prepare("DELETE FROM pages").run();
};
const versions = async () =>
  bench.app.jobs.profiles
    .versions((await bench.app.jobs.resolve(PAGE)).id)
    .map((p) => `${p.version}:${p.state}`);

describe("job lists without a feed", () => {
  it.each(["cards", "table"] as const)("reads titles, places and links from %s", async (layout) => {
    bench = await makeBench();
    bench.world.set(PAGE, listPage(someJobs(12), layout));
    const result = await bench.call("find_jobs", { company: PAGE, limit: 20 });
    expect(result).toMatchObject({ status: "ok", total: 12 });
    expect(result.jobs).toContainEqual(
      expect.objectContaining({
        title: "Backend Engineer 1",
        location: "Bengaluru",
        url: "https://acme.test/careers/job-0",
      }),
    );
  });

  it("finds a job board address inside the page's own data", async () => {
    bench = await makeBench();
    const apply = (id: string) =>
      `&quot;applyUrl&quot;:&quot;https://jobs.ashbyhq.com/acme/${id}/application&quot;`;
    bench.world.set(
      PAGE,
      `<html><body><h1>Careers</h1><p>${"Work with us on things. ".repeat(20)}</p><x-island props="{${apply("a1")},${apply("a2")}}"></x-island></body></html>`,
    );
    bench.world.set(
      "https://api.ashbyhq.com/posting-api/job-board/acme",
      JSON.stringify({
        jobs: [
          {
            id: "a1",
            title: "Engineer",
            jobUrl: "https://jobs.ashbyhq.com/acme/a1",
            applyUrl: "https://jobs.ashbyhq.com/acme/a1/application",
            descriptionPlain: "Text",
          },
        ],
      }),
    );
    const result = await bench.call("find_jobs", { company: PAGE });
    expect(result.jobs[0].url).toBe("https://jobs.ashbyhq.com/acme/a1");
  });

  it("reads a list from data inside the page", async () => {
    bench = await makeBench();
    const jobs = someJobs(3).map((job) => ({
      title: job.title,
      slug: job.id,
      location: { name: job.place },
    }));
    bench.world.set(
      PAGE,
      `<html><body><h1>Careers</h1><p>${"Some words about the company. ".repeat(20)}</p><a href="/jobs/job-0">Newest</a>
       <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { jobs } } })}</script></body></html>`,
    );
    const result = await bench.call("find_jobs", { company: PAGE });
    expect(result.jobs.map((job: { url: string }) => job.url).sort()).toEqual([
      "https://acme.test/jobs/job-0",
      "https://acme.test/jobs/job-1",
      "https://acme.test/jobs/job-2",
    ]);
  });

  it("follows the next page and reports a list that is shorter than stated", async () => {
    bench = await makeBench();
    const withNext = listPage(someJobs(5)).replace(
      "<footer>",
      '<p>12 open positions</p><a rel="next" href="/careers?page=2">Next</a><footer>',
    );
    bench.world.set(PAGE, withNext);
    bench.world.set(`${PAGE}?page=2`, listPage(someJobs(5, 5)));
    const result = await bench.call("find_jobs", { company: PAGE });
    expect(result).toMatchObject({ status: "partial", total: 10 });
    expect(result.message).toContain("10 of 12");
  });

  it("says so when jobs are listed without links", async () => {
    bench = await makeBench();
    const items = someJobs(3).map(
      (job) => `<div class="card"><h3 class="t">${job.title}</h3><button>Apply</button></div>`,
    );
    bench.world.set(
      PAGE,
      `<html><body><h1>Open positions</h1><p>${"We like people who care. ".repeat(20)}</p>${items.join("")}</body></html>`,
    );
    const result = await bench.call("find_jobs", { company: PAGE });
    expect(result.total).toBe(3);
    expect(result.message).toContain("do not build links yourself");
    expect(new Set(result.jobs.map((job: { url: string }) => job.url))).toEqual(new Set([PAGE]));
    expect(new Set(result.jobs.map((job: { job_id: string }) => job.job_id)).size).toBe(3);
  });

  it("reads roles that are buttons without links", async () => {
    bench = await makeBench();
    const roles = ["Backend Engineer", "Data Scientist", "Talent Partner"].map(
      (role) =>
        `<li><button><span class="role">${role}</span><span class="team">Some Team</span></button></li>`,
    );
    bench.world.set(
      "https://acme.test/careers",
      `<html><body><h1>Careers</h1><p>${"We like to work together on useful things for people. ".repeat(6)}</p><ul>${roles.join("")}</ul></body></html>`,
    );
    const result = await bench.call("find_jobs", { company: "https://acme.test/careers" });
    expect(result).toMatchObject({ total: 3 });
    expect(result.message).toContain("do not build links");
  });

  it("does not take staff or blog posts for openings", async () => {
    bench = await makeBench();
    const people = ["Senior Engineer", "Sales Manager", "Data Scientist"].map(
      (role) => `<div><b>Some Person</b><p class="role">${role}</p></div>`,
    );
    bench.world.set(
      "https://acme.test/team",
      `<html><body><h1>Our team</h1><p>${"We are a friendly group. ".repeat(20)}</p>${people.join("")}</body></html>`,
    );
    expect(await bench.call("find_jobs", { company: "https://acme.test/team" })).toMatchObject({
      status: "failed",
      total: 0,
    });
  });
});

describe("layout changes", () => {
  it("learns new rules, keeps the old version and can roll back", async () => {
    bench = await makeBench();
    change(listPage(someJobs(12)));
    expect(await read()).toMatchObject({ status: "ok", count: 12 });
    change(listPage(someJobs(13), "table"));
    const after = await read();
    expect(after).toMatchObject({ status: "ok", count: 13 });
    expect(after.message).toContain("learned new rules");
    expect(after.diff.added).toHaveLength(1);
    expect(await versions()).toEqual(["2:active", "1:retired"]);
    // The site goes back to its earlier design: version 1 is used again.
    change(listPage(someJobs(13)));
    expect((await read()).message).toContain("went back to version 1");
    expect(await versions()).toEqual(["2:retired", "1:active"]);
    const { id } = await bench.app.jobs.resolve(PAGE);
    bench.app.jobs.profiles.rollback(id, 2);
    expect(await versions()).toEqual(["2:active", "1:retired"]);
  });

  it("does not trust new rules that miss the known jobs, until a second read agrees", async () => {
    bench = await makeBench();
    change(listPage(someJobs(12)));
    await read();
    change(listPage(someJobs(12, 100), "table"));
    const first = await read();
    expect(first).toMatchObject({ status: "failed" });
    expect(first.message).toContain("not used yet");
    expect(bench.app.jobs.search({}).length).toBe(12);
    expect(await read()).toMatchObject({ status: "ok", count: 12 });
  });

  it("reports a failure when nothing can be learned", async () => {
    bench = await makeBench();
    change(listPage(someJobs(12)));
    await read();
    change(
      `<html><body><h1>Acme</h1><p>${"This page is being rebuilt, come back soon. ".repeat(20)}</p></body></html>`,
    );
    expect(await read()).toMatchObject({ status: "failed" });
    expect(bench.app.jobs.search({}).length).toBe(12);
  });

  it("lets the model pick the list when titles are in another language", async () => {
    const titles = [
      "Sachbearbeiter Einkauf",
      "Kfz-Mechatroniker Werkstatt",
      "Lagerist Nachtschicht",
    ];
    const model = new FakeModel(({ page }) => ({
      group: Number(
        page
          .split("\n")
          .find((line) => line.includes("Lagerist"))
          ?.match(/\d+/)?.[0],
      ),
    }));
    bench = await makeBench({ model });
    const rows = titles.map(
      (title, i) => `<li><a class="t" href="/stellen/${i}">${title}</a></li>`,
    );
    change(
      `<html><body><h1>Karriere</h1><p>${"Wir freuen uns auf dich in unserem Haus. ".repeat(20)}</p><ul>${rows.join("")}</ul></body></html>`,
    );
    const result = await read();
    expect(result).toMatchObject({ status: "ok", count: 3 });
    expect(bench.app.jobs.profiles.versions(result.source.id)[0]!.origin).toBe("model");
  });
});

describe("lists that a script fills", () => {
  const shell = (says: string) =>
    `<html><body><h1>Jobs</h1><p>${"We build useful things together every day. ".repeat(20)}</p><p>${says}</p></body></html>`;
  const shows = (html: string) => ({
    render: async (url: string) => ({ html, url, status: 200, ms: 1 }),
    close: async () => {},
  });

  it("does not believe '0 jobs' in plain HTML before a browser has looked", async () => {
    bench = await makeBench({ browser: shows(listPage(someJobs(6))) });
    change(shell("0 jobs available"));
    expect(await read()).toMatchObject({ status: "ok", count: 6 });
    await bench.close();
    bench = await makeBench({ env: { WEBCRAWLER_BROWSER: "off" } });
    change(shell("0 jobs available"));
    expect(await read()).toMatchObject({ status: "failed" });
  });

  it("says that a SmartRecruiters list cannot be read, even when it looks empty", async () => {
    bench = await makeBench();
    const url = "https://careers.smartrecruiters.com/Acme";
    bench.world.set(url, "<html><body><h1>Acme</h1><p>No jobs found</p></body></html>");
    expect(await bench.call("find_jobs", { company: url })).toMatchObject({
      status: "failed",
      message: expect.stringContaining("SmartRecruiters"),
      jobs: [],
    });
  });

  it("tries the browser before it asks the model", async () => {
    const model = new FakeModel(() => ({ group: 1 }));
    bench = await makeBench({ model, browser: shows(listPage(someJobs(6))) });
    change(
      shell(
        '<ul><li><a href="/a/b/one">Culture</a></li><li><a href="/a/b/two">Perks</a></li></ul>',
      ),
    );
    expect(await read()).toMatchObject({ status: "ok", count: 6 });
    expect(model.asked).toHaveLength(0);
  });

  it("does not offer a menu to the model as a list of jobs", async () => {
    const model = new FakeModel(() => ({ group: 1 }));
    bench = await makeBench({ model });
    change(
      shell('<ul><li><a href="/culture">Culture</a></li><li><a href="/perks">Perks</a></li></ul>'),
    );
    expect(await read()).toMatchObject({ status: "failed" });
  });
});

describe("silent failures", () => {
  it("calls a list incomplete when more pages are behind a button", async () => {
    bench = await makeBench({ env: { WEBCRAWLER_BROWSER: "off" } });
    change(
      listPage(someJobs(7)).replace(
        "</section>",
        '</section><div class="pagination"><button aria-label="Next page">Next</button></div>',
      ),
    );
    expect(await read()).toMatchObject({ status: "partial", count: 7 });
  });

  it("calls a list that suddenly empties suspicious and closes nothing", async () => {
    bench = await makeBench();
    const feed = "https://boards-api.greenhouse.io/v1/boards/acme/jobs";
    const jobs = someJobs(12).map((job, i) => ({
      id: i + 1,
      title: job.title,
      absolute_url: `https://job-boards.greenhouse.io/acme/jobs/${i + 1}`,
      content: "Work",
    }));
    bench.world.set(feed, JSON.stringify({ jobs }));
    const board = "https://job-boards.greenhouse.io/acme";
    expect(await bench.call("find_jobs", { company: board })).toMatchObject({
      status: "ok",
      total: 12,
    });
    bench.world.set(feed, JSON.stringify({ jobs: [] }));
    const source = await bench.app.jobs.resolve(board);
    expect(await bench.app.jobs.read(source)).toMatchObject({ status: "suspicious" });
    expect(bench.app.jobs.search({}).length).toBe(12);
    bench.world.set(feed, JSON.stringify({ jobs: jobs.slice(0, 2) }));
    expect(await bench.app.jobs.read(await bench.app.jobs.resolve(board))).toMatchObject({
      status: "suspicious",
    });
    expect(bench.app.jobs.search({}).length).toBe(12);
  });

  it("never says 'no jobs' for a page it could not understand", async () => {
    bench = await makeBench();
    bench.world.set(
      PAGE,
      `<html><body><h1>Careers</h1><p>${"We are always happy to talk. ".repeat(20)}</p></body></html>`,
    );
    expect(await bench.call("find_jobs", { company: PAGE })).toMatchObject({
      status: "failed",
      total: 0,
    });
    bench.app.db.prepare("DELETE FROM pages").run();
    bench.world.set(
      PAGE,
      `<html><body><h1>Careers</h1><p>${"We are always happy to talk. ".repeat(20)}</p><p>There are currently no open positions.</p></body></html>`,
    );
    expect(await bench.call("find_jobs", { company: PAGE })).toMatchObject({ status: "empty" });
  });
});

describe("find_career_page", () => {
  const home = (body: string) =>
    `<html><head><title>Acme</title></head><body><h1>Acme</h1><p>${"We make tools that last. ".repeat(20)}</p>${body}</body></html>`;

  it("follows the website's own link and hands find_jobs an address that works", async () => {
    bench = await makeBench();
    bench.world.set("https://acme.test/", home('<a href="/careers">Careers</a>'));
    bench.world.set("https://acme.test/careers", listPage(someJobs(6)));
    const found = await bench.call("find_career_page", { company: "Acme", website: "acme.test" });
    expect(found).toMatchObject({
      status: "ok",
      careers_url: "https://acme.test/careers",
      confidence: "verified",
    });
    expect(await bench.call("find_jobs", { company: found.careers_url })).toMatchObject({
      status: "ok",
      total: 6,
    });
    await bench.close();
  });

  it("does not make up an address when there is none", async () => {
    bench = await makeBench();
    bench.world.set("https://acme.test/", home('<a href="/about">About</a>'));
    const none = await bench.call("find_career_page", { company: "Acme", website: "acme.test" });
    expect(none).toMatchObject({ status: "failed", error: "not_found" });
    expect(none.careers_url).toBeUndefined();
    await bench.close();
  });
});
