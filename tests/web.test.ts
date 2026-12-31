import { afterEach, describe, expect, it } from "vitest";
import { type Bench, FakeModel, makeBench, makeWorld } from "./world.js";

let bench: Bench;
afterEach(() => bench?.close());
const words =
  "We write about making small tools that last for many years and stay easy to repair at home. ".repeat(
    4,
  );
const page = (title: string, body: string) =>
  `<html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${words}</p>${body}</main></body></html>`;

/** A site of `size` pages, each linking to the next two. */
const site = (at: Bench, size: number) => {
  for (let i = 0; i < size; i += 1)
    at.world.set(
      `https://docs.test/p/${i}`,
      page(
        `Page ${i}`,
        `<a href="/p/${i + 1}">next</a> <a href="/p/${i + 2}">after</a> <a href="https://other.test/x">out</a><a href="/file.pdf">file</a>`,
      ),
    );
};
const finished = async (at: Bench, id: string) => {
  for (;;) {
    const now = await at.call("crawl_status", { crawl_id: id });
    if (now.state !== "running") return now;
    await new Promise((done) => setTimeout(done, 50));
  }
};

describe("crawl", () => {
  it("follows links on the same site and reports pages it could not read", async () => {
    bench = await makeBench();
    site(bench, 5);
    const { crawl_id } = await bench.call("crawl", { url: "https://docs.test/p/0", max_depth: 10 });
    const done = await finished(bench, crawl_id);
    // Pages 5 and 6 are linked but missing.
    expect(done).toMatchObject({
      status: "partial",
      state: "done",
      pages_read: 5,
      pages_failed: 2,
    });
    expect(done.pages.map((row: { url: string }) => row.url).sort()).toEqual(
      [0, 1, 2, 3, 4, 5, 6].map((i) => `https://docs.test/p/${i}`),
    );
    expect(
      bench.world.seen.some((line) => line.includes("other.test") || line.includes(".pdf")),
    ).toBe(false);
    expect(new Set(bench.world.seen).size).toBe(bench.world.seen.length);
  });

  it("stops at the page limit and says so", async () => {
    bench = await makeBench();
    site(bench, 30);
    const { crawl_id } = await bench.call("crawl", {
      url: "https://docs.test/p/0",
      max_pages: 4,
      max_depth: 10,
    });
    const done = await finished(bench, crawl_id);
    expect(done.pages_read).toBe(4);
    expect(done.message).toContain("limit of 4");
  });

  it("obeys robots.txt and never calls an unreadable site done", async () => {
    bench = await makeBench();
    site(bench, 3);
    bench.world.set("https://docs.test/robots.txt", "User-agent: *\nDisallow: /p/1");
    const some = await finished(
      bench,
      (await bench.call("crawl", { url: "https://docs.test/p/0" })).crawl_id,
    );
    expect(some.pages.find((row: { url: string }) => row.url.endsWith("/p/1"))).toMatchObject({
      status: "failed",
    });
    expect(bench.world.seen).not.toContain("GET https://docs.test/p/1");
    const none = await finished(
      bench,
      (await bench.call("crawl", { url: "https://gone.test/" })).crawl_id,
    );
    expect(none).toMatchObject({ status: "failed", state: "failed", pages_read: 0 });
  });
});

describe("map", () => {
  it("reads nested sitemaps named in robots.txt, and the page's links", async () => {
    bench = await makeBench();
    const { world } = bench;
    world.set("https://acme.test/robots.txt", "Sitemap: https://acme.test/maps.xml");
    world.set(
      "https://acme.test/maps.xml",
      `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://acme.test/a.xml</loc></sitemap></sitemapindex>`,
    );
    world.set(
      "https://acme.test/a.xml",
      `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://acme.test/pricing</loc></url><url><loc>https://acme.test/team/open-roles</loc></url></urlset>`,
    );
    world.set(
      "https://acme.test/",
      page("Acme", '<a href="/contact">Contact</a><a href="https://else.test/">Else</a>'),
    );
    const all = await bench.call("map", { url: "https://acme.test/" });
    expect(all.urls).toEqual([
      "https://acme.test/pricing",
      "https://acme.test/team/open-roles",
      "https://acme.test/contact",
    ]);
    expect(all.found_in).toEqual(["sitemap", "links"]);
    expect((await bench.call("map", { url: "https://acme.test/", search: "roles" })).urls).toEqual([
      "https://acme.test/team/open-roles",
    ]);
  });
  it("fails plainly when the site cannot be read", async () => {
    bench = await makeBench();
    expect(await bench.call("map", { url: "https://gone.test/" })).toMatchObject({
      status: "failed",
      isError: true,
    });
  });
});

describe("batch_scrape", () => {
  it("reads what it can, names what it cannot, and stays small", async () => {
    bench = await makeBench();
    for (let i = 0; i < 9; i += 1)
      bench.world.set(`https://a.test/${i}`, page(`P${i}`, `<p>${words.repeat(20)}</p>`));
    const urls = Array.from({ length: 10 }, (_, i) => `https://a.test/${i}`);
    const result = await bench.call("batch_scrape", { urls });
    expect(result).toMatchObject({ status: "partial" });
    expect(result.pages[9]).toMatchObject({ status: "failed", url: "https://a.test/9" });
    expect(JSON.stringify(result).length).toBeLessThan(6500);
  });
});

describe("extract", () => {
  const url = "https://shop.test/kettle";
  const body = `<script type="application/ld+json">{"@type":"Product","name":"Kettle","offers":{"price":"24.50","priceCurrency":"EUR"},"author":{"@type":"Person","name":"Ada"}}</script>
    <table><tr><th>Weight</th><td>1.2 kg</td></tr></table><p>Colour: green</p><p>It ships from our store in Pune within three days.</p>`;
  it("uses data, then labels, then the model, and keeps only quoted values", async () => {
    const model = new FakeModel(() => ({
      "ships from": { value: "Pune", quote: "It ships from our store in Pune" },
      warranty: { value: "2 years", quote: "2 years warranty" },
    }));
    bench = await makeBench({ model });
    bench.world.set(url, page("Kettle", body));
    const result = await bench.call("extract", {
      url,
      fields: ["price", "author", "weight", "colour", "ships from", "warranty"],
    });
    expect(result).toMatchObject({
      status: "partial",
      unknown: ["warranty"],
      fields: {
        price: { value: "24.50", confidence: "verified", method: "json_ld" },
        author: { value: "Ada", confidence: "verified" },
        weight: { value: "1.2 kg", confidence: "stated" },
        colour: { value: "green", evidence: "Colour: green" },
        "ships from": { value: "Pune", confidence: "unclear", method: "model" },
      },
    });
  });
  it("says when no model could look further", async () => {
    bench = await makeBench();
    bench.world.set(url, page("Kettle", body));
    const result = await bench.call("extract", { url, fields: ["warranty"] });
    expect(result).toMatchObject({ status: "unknown", unknown: ["warranty"] });
    expect(result.message).toContain("no local model");
  });
});

describe("watched pages", () => {
  const url = "https://news.test/";
  it("shows added and removed lines, and keeps the copy when the page breaks", async () => {
    bench = await makeBench();
    bench.world.set(url, page("News", "<p>Doors open at nine.</p>"));
    expect(await bench.call("monitor", { url })).toMatchObject({ state: "first" });
    expect(await bench.call("monitor", { url })).toMatchObject({ state: "same" });
    bench.world.set(url, page("News", "<p>Doors open at ten.</p>"));
    expect(await bench.call("monitor", { url })).toMatchObject({
      state: "changed",
      added: ["Doors open at ten."],
      removed: ["Doors open at nine."],
    });
    expect(await bench.call("diff", { url })).toMatchObject({
      status: "ok",
      added: ["Doors open at ten."],
    });
    bench.world.set(
      url,
      "<html><body><p>Something went wrong, sorry about that. Try again.</p></body></html>",
    );
    expect(await bench.call("monitor", { url })).toMatchObject({ status: "suspicious" });
    bench.world.set(url, { status: 503 });
    expect(await bench.call("monitor", { url })).toMatchObject({ status: "failed" });
    const { watched } = await bench.call("monitor");
    expect(watched).toEqual([expect.objectContaining({ url, status: "failed" })]);
    expect(await bench.call("monitor", { url, stop: true })).toMatchObject({ state: "stopped" });
    expect(await bench.call("monitor")).toMatchObject({ status: "empty" });
  });
});

describe("verify", () => {
  it("finds words across tags and denies the rest, hidden text included", async () => {
    bench = await makeBench();
    bench.world.set(
      "https://a.test/",
      page("A", '<p>Founded in <b>1998</b> in Pune.</p><p style="display:none">Won an award</p>'),
    );
    const { results, status } = await bench.call("verify", {
      url: "https://a.test/",
      quotes: ["founded in 1998 in pune", "Won an award"],
    });
    expect(status).toBe("partial");
    expect(results.map((row: { found: boolean }) => row.found)).toEqual([true, false]);
  });
});

describe("bad input", () => {
  it("refuses a page made to nest without end, at once", async () => {
    bench = await makeBench();
    const url = "https://deep.test/careers";
    bench.world.set(
      url,
      `<html><body>${"<div>".repeat(200_000)}Hi${"</div>".repeat(200_000)}</body></html>`,
    );
    const started = Date.now();
    for (const [name, input] of [
      ["scrape", { url }],
      ["find_jobs", { company: url }],
    ] as const)
      expect(await bench.call(name, input)).toMatchObject({
        status: "failed",
        message: expect.stringContaining("too deeply"),
      });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("names an input it does not know instead of ignoring it", async () => {
    bench = await makeBench();
    const answer = await bench.call("find_jobs", { url: "https://a.test/careers" });
    expect(answer.isError).toBe(true);
    expect(answer.message).toContain("url");
  });
});

describe("search_web", () => {
  it("says plainly when no search engine is set", async () => {
    bench = await makeBench();
    expect(await bench.call("search_web", { query: "acme" })).toMatchObject({
      status: "failed",
      error: "not_configured",
      next: expect.stringContaining("WEBCRAWLER_SEARXNG_URL"),
    });
  });

  it("returns SearXNG's results, and never calls a broken engine 'empty'", async () => {
    const engine = await makeWorld();
    try {
      bench = await makeBench({ env: { WEBCRAWLER_SEARXNG_URL: engine.origin } });
      const answer = (body: object) => engine.set(`${engine.origin}/search`, JSON.stringify(body));
      answer({
        results: [
          { url: "https://acme.test/", title: "Acme", content: "Tools" },
          { url: "javascript:alert(1)", title: "Bad", content: null },
        ],
      });
      expect(await bench.call("search_web", { query: "acme tools" })).toMatchObject({
        status: "ok",
        results: [{ title: "Acme", url: "https://acme.test/", snippet: "Tools" }],
      });
      expect(engine.seen[0]).toContain("q=acme+tools&format=json");
      answer({ results: [], unresponsive_engines: [["bing", "timeout"]] });
      expect(await bench.call("search_web", { query: "acme" })).toMatchObject({
        status: "failed",
        message: expect.stringContaining("bing"),
      });
      answer({ results: [], unresponsive_engines: [] });
      expect(await bench.call("search_web", { query: "acme" })).toMatchObject({ status: "empty" });
      engine.set(`${engine.origin}/search`, { status: 403, body: "no" });
      expect(await bench.call("search_web", { query: "acme" })).toMatchObject({
        status: "failed",
        next: expect.stringContaining("search.formats"),
      });
    } finally {
      await engine.close();
    }
  });
});
