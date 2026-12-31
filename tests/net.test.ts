import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { isPrivateAddress, Net } from "../src/net.js";
import { type Bench, makeBench, testConfig } from "./world.js";

let bench: Bench;
afterEach(() => bench?.close());

describe("address checks", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.20.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "64:ff9b::7f00:1",
  ])("%s is private", (address) => expect(isPrivateAddress(address)).toBe(true));
  it.each(["8.8.8.8", "1.1.1.1", "2606:4700::1111"])("%s is public", (address) =>
    expect(isPrivateAddress(address)).toBe(false),
  );

  it("refuses private addresses, odd spellings and other protocols", async () => {
    bench = await makeBench({ env: { WEBCRAWLER_ALLOW_PRIVATE_HOSTS: "" } });
    for (const url of [
      "http://127.0.0.1/",
      "http://2130706433/",
      "http://0x7f.1/",
      "http://[::1]/",
      "http://[::ffff:10.0.0.1]/",
    ]) {
      const result = await bench.call("scrape", { url });
      expect(result, url).toMatchObject({ isError: true, error: "private_address" });
    }
    for (const url of [
      "file:///etc/passwd",
      "ftp://example.com/",
      "http://user:pass@example.com/",
      "nonsense",
    ])
      expect(await bench.call("scrape", { url }), url).toMatchObject({ error: "invalid_input" });
    expect(bench.world.seen).toEqual([]);
  });

  it("refuses a public name that resolves to this machine", async () => {
    const db = openDb(":memory:");
    const net = new Net(db, testConfig({ WEBCRAWLER_ALLOW_PRIVATE_HOSTS: "" }));
    await expect(net.get("http://localhost:8099/")).rejects.toMatchObject({
      code: "private_address",
    });
    db.close();
  });

  it("refuses a redirect to a private address", async () => {
    bench = await makeBench({ env: { WEBCRAWLER_ALLOW_PRIVATE_HOSTS: "" } });
    bench.world.set("https://a.test/", {
      status: 302,
      headers: { location: "http://169.254.169.254/latest" },
    });
    expect(await bench.call("scrape", { url: "https://a.test/" })).toMatchObject({
      error: "private_address",
    });
  });
});

const text = `<html><body><main><h1>Hello</h1><p>${"Plain readable words for a page. ".repeat(20)}</p></main></body></html>`;

describe("politeness", () => {
  it("obeys robots.txt and asks for it once", async () => {
    bench = await makeBench();
    bench.world.set("https://a.test/robots.txt", {
      body: "User-agent: *\nDisallow: /private",
      headers: { "content-type": "text/plain" },
    });
    bench.world.set("https://a.test/private/x", text);
    bench.world.set("https://a.test/open", text);
    expect(await bench.call("scrape", { url: "https://a.test/private/x" })).toMatchObject({
      error: "robots_disallowed",
    });
    expect(await bench.call("scrape", { url: "https://a.test/open" })).toMatchObject({
      status: "ok",
    });
    expect(bench.world.seen).toEqual(["GET https://a.test/robots.txt", "GET https://a.test/open"]);
  });

  it("does not read a site whose robots.txt is broken", async () => {
    bench = await makeBench();
    bench.world.set("https://a.test/robots.txt", { status: 503 });
    bench.world.set("https://a.test/", text);
    expect(await bench.call("scrape", { url: "https://a.test/" })).toMatchObject({
      error: "robots_unreachable",
    });
    expect(bench.world.seen).not.toContain("GET https://a.test/");
  });

  it("waits between requests to one host, as long as robots.txt asks", async () => {
    bench = await makeBench();
    bench.world.set("https://a.test/robots.txt", { body: "User-agent: *\nCrawl-delay: 1" });
    for (const page of ["1", "2", "3"]) bench.world.set(`https://a.test/${page}`, text);
    await bench.call("scrape", { url: "https://a.test/1" });
    const started = Date.now();
    await Promise.all([
      bench.call("scrape", { url: "https://a.test/2" }),
      bench.call("scrape", { url: "https://a.test/3" }),
    ]);
    expect(Date.now() - started).toBeGreaterThan(1500);
  });

  it("stops when a site says 429 and reports the pause", async () => {
    bench = await makeBench();
    bench.world.set("https://a.test/", { status: 429, headers: { "retry-after": "120" } });
    expect(await bench.call("scrape", { url: "https://a.test/" })).toMatchObject({
      error: "rate_limited",
    });
    const before = bench.world.seen.length;
    expect(await bench.call("scrape", { url: "https://a.test/2" })).toMatchObject({
      error: "rate_limited",
    });
    expect(bench.world.seen.length).toBe(before);
  });

  it("says who it is, and nothing about the user", async () => {
    bench = await makeBench();
    let headers: Record<string, unknown> = {};
    bench.world.set("https://a.test/", (request) => {
      headers = request.headers;
      return text;
    });
    await bench.call("scrape", { url: "https://a.test/" });
    expect(headers["user-agent"]).toBe("WebCrawler/0.1 (self-hosted; obeys robots.txt)");
    expect(headers.cookie).toBeUndefined();
  });
});

describe("walls", () => {
  it.each([
    [
      "captcha",
      `<html><title>Just a moment...</title><body><div class="cf-turnstile"></div><p>Verify you are human</p></body></html>`,
      403,
    ],
    [
      "login",
      `<html><title>Sign in</title><body><form><input name="user"><input type="password"></form></body></html>`,
      200,
    ],
  ])("asks for the user at a %s wall", async (_, body, status) => {
    bench = await makeBench();
    bench.world.set("https://a.test/", { status, body });
    expect(await bench.call("scrape", { url: "https://a.test/" })).toMatchObject({
      status: "needs_user",
      isError: true,
    });
  });
});
