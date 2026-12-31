/** Uses the Chrome or Edge on this machine. Skipped when there is none. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type App, createApp } from "../src/app.js";
import { toCrawlError } from "../src/errors.js";
import { makeWorld, testConfig, type World } from "./world.js";

const world: World = await makeWorld();
const app: App = createApp(testConfig({ WEBCRAWLER_MODEL_ENABLED: "0" }));
const at = (path: string) => `${world.origin}${path}`;
// "localhost" is private and, unlike 127.0.0.1, not allowed in these tests.
const secret = at("/secret").replace("127.0.0.1", "localhost");
const words = "Plain words that make the page long enough to be kept. ".repeat(6);
world.set(at("/ok"), `<html><body><p>${words}</p></body></html>`);
const usable = await app.pages.load(at("/ok"), { render: "always" }).then(
  () => true,
  (error) => toCrawlError(error).code !== "not_configured",
);
beforeAll(() => {
  world.seen.length = 0;
});
afterAll(async () => {
  await app.close();
  await world.close();
});

describe.skipIf(!usable)("the browser", () => {
  it("renders a page made by a script, and only when it has to", async () => {
    const script = `const l=document.querySelector("#root");for(let i=0;i<30;i++)l.innerHTML+="<p>Backend Engineer number "+i+"</p>"`;
    world.set(
      at("/app"),
      `<html><body><div id="root"></div><script src="/app.js"></script></body></html>`,
    );
    world.set(at("/app.js"), { body: script, headers: { "content-type": "text/javascript" } });
    const page = await app.pages.load(at("/app"));
    expect(page.via).toBe("browser");
    expect(page.body).toContain("Backend Engineer number 29");
    world.set(at("/plain"), `<html><body><p>${words}</p></body></html>`);
    expect((await app.pages.load(at("/plain"))).via).toBe("http");
  }, 60_000);

  it("cannot be used by a page to reach a private address or to send a form", async () => {
    world.set(secret, "secret");
    world.set(
      at("/trap"),
      `<html><body><p>${words}</p><p id="got">nothing</p><iframe src="${secret}?frame"></iframe><script src="${secret}?script"></script>
       <form method="post" action="/buy"><input name="a" value="1"></form>
       <script>fetch("${secret}?fetch",{mode:"no-cors"}).then(()=>got.textContent="reached").catch(()=>{});document.forms[0].submit()</script></body></html>`,
    );
    const page = await app.pages.load(at("/trap"), { render: "always" });
    expect(page.body).toContain('id="got">nothing');
    expect(world.seen.filter((line) => /secret|POST/.test(line))).toEqual([]);
  }, 60_000);

  it("does not follow a redirect to a private address", async () => {
    world.set(at("/away"), { status: 302, headers: { location: secret } });
    await expect(app.pages.load(at("/away"), { render: "always" })).rejects.toThrow();
    expect(world.seen.filter((line) => line.includes("secret"))).toEqual([]);
  }, 60_000);

  it("reads every page of a list that only has a next button", async () => {
    const script = `let n=1;const draw=()=>{list.innerHTML=[1,2,3,4].map(i=>'<li><a href="/jobs/'+n+i+'">Backend Engineer '+n+i+'</a></li>').join("");next.disabled=n===3};next.onclick=()=>{n++;label.textContent="page "+n;setTimeout(draw,700)};draw()`;
    world.set(
      at("/careers"),
      `<html><body><h1>Open positions</h1><p>${words}</p><ul id="list"></ul><div class="pagination"><button id="next" aria-label="Next page">Next</button><i id="label"></i></div><script src="/pager.js"></script></body></html>`,
    );
    world.set(at("/pager.js"), { body: script, headers: { "content-type": "text/javascript" } });
    const read = await app.jobs.read(await app.jobs.resolve(at("/careers")));
    expect(read).toMatchObject({ status: "ok", count: 12 });
    expect(read.source.pagination).toBe("next_button");
  }, 60_000);

  it("reports a human check instead of passing it", async () => {
    world.set(
      at("/check"),
      `<html><head><title>Just a moment...</title></head><body><script src="https://challenges.cloudflare.com/x.js"></script>Verify you are human</body></html>`,
    );
    await expect(app.pages.load(at("/check"), { render: "always" })).rejects.toMatchObject({
      code: "needs_user",
    });
  }, 60_000);
});
