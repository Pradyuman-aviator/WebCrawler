/**
 * Companies that say they are hiring, and people who can be asked for a
 * referral. Only public pages and open APIs are read; e-mail addresses are
 * left out, and nobody is contacted: that is for the user to do.
 */
import { z } from "zod";
import type { App } from "../app.js";
import { linksOf } from "../content.js";
import { iso } from "../db.js";
import { CrawlError, toCrawlError } from "../errors.js";
import { canSearch, searchWeb } from "../search.js";
import { clip, companyKey, htmlToText, oneLine } from "../text.js";
import { matchesPlace } from "./places.js";

const YC = "https://yc-oss.github.io/api/companies/hiring.json";
const HN = "https://hn.algolia.com/api/v1";
const GITHUB = "https://api.github.com";
const DAY = 86_400_000;

const Yc = z.array(
  z.object({
    name: z.string(),
    website: z.string().nullish(),
    one_liner: z.string().nullish(),
    long_description: z.string().nullish(),
    all_locations: z.string().nullish(),
    regions: z.array(z.string()).nullish(),
    tags: z.array(z.string()).nullish(),
    industry: z.string().nullish(),
    url: z.string(),
  }),
);
const Hits = z.object({
  hits: z.array(
    z.object({
      objectID: z.string(),
      author: z.string().nullish(),
      title: z.string().nullish(),
      comment_text: z.string().nullish(),
      parent_id: z.number().nullish(),
      story_id: z.number().nullish(),
      created_at: z.string(),
    }),
  ),
});

export type Company = {
  company: string;
  about: string;
  website: string | null;
  location: string;
  source: "saved jobs" | "Y Combinator" | "Hacker News";
  source_url: string;
};
export type Lead = { name: string; url: string; about: string; why: string; source: string };
export type Gathered<T> = { rows: T[]; failed: string[] };

const noMail = (text: string) =>
  text.replace(/\S+\s*(?:@|\[at\]|\(at\))\s*\S+/gi, "[address left out]");

export async function discoverCompanies(
  app: App,
  input: { query: string; location: string },
): Promise<Gathered<Company>> {
  const { query, location } = input;
  const words = query
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
  const fits = (text: string) => words.every((word) => text.toLowerCase().includes(word));

  const saved = new Map<string, Company & { jobs: number }>();
  for (const job of app.jobs.search({ query, location })) {
    const known = saved.get(job.company_key);
    if (known) known.jobs += 1;
    else
      saved.set(job.company_key, {
        jobs: 1,
        company: job.company,
        about: "",
        website: null,
        location: job.location,
        source: "saved jobs",
        source_url: job.url,
      });
  }
  const own = [...saved.values()]
    .sort((a, b) => b.jobs - a.jobs)
    .map(({ jobs, ...row }) => ({ ...row, about: `${jobs} saved open jobs match.` }));

  const yc = async (): Promise<Company[]> => {
    const page = await app.pages.load(YC, { maxAgeMs: DAY });
    return Yc.parse(JSON.parse(page.body))
      .filter(
        (row) =>
          fits(
            [row.name, row.one_liner, row.long_description, row.industry, row.tags?.join(" ")].join(
              " ",
            ),
          ) &&
          (!location ||
            matchesPlace(`${row.all_locations ?? ""} ${row.regions?.join(" ") ?? ""}`, location)),
      )
      .map((row) => ({
        company: row.name,
        about: clip(oneLine(row.one_liner ?? ""), 160),
        website: row.website || null,
        location: clip(row.all_locations ?? "", 80),
        source: "Y Combinator" as const,
        source_url: row.url,
      }));
  };
  const hn = async (): Promise<Company[]> =>
    (await hiringPosts(app, query, 1))
      .filter(
        ({ text }) => fits(text) && (!location || matchesPlace(text.split("\n")[0]!, location)),
      )
      .map((post) => ({
        company: post.company,
        about: clip(noMail(oneLine(post.text)), 200),
        website: post.website,
        location: "",
        source: "Hacker News" as const,
        source_url: post.url,
      }));

  const { rows, failed } = await gather({ "Y Combinator": yc, "Hacker News": hn });
  const seen = new Set<string>();
  const all = [...own, ...rows].filter((row) => {
    const key = companyKey(row.company);
    return seen.has(key) ? false : seen.add(key);
  });
  return { rows: all, failed };
}

async function gather<T>(sources: Record<string, () => Promise<T[]>>): Promise<Gathered<T>> {
  const names = Object.keys(sources);
  const results = await Promise.allSettled(names.map((name) => sources[name]!()));
  return {
    rows: results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
    failed: results.flatMap((result, i) =>
      result.status === "rejected"
        ? [`${names[i]}: ${clip(toCrawlError(result.reason).message, 120)}`]
        : [],
    ),
  };
}

/** Posts by employers in the monthly "Who is hiring?" threads. */
async function hiringPosts(app: App, query: string, months: number) {
  const hits = async (path: string, params: Record<string, string>) => {
    const page = await app.pages.load(`${HN}/${path}?${new URLSearchParams(params)}`, {
      maxAgeMs: DAY / 4,
    });
    return Hits.parse(JSON.parse(page.body)).hits;
  };
  const threads = (
    await hits("search_by_date", { tags: "story,author_whoishiring", hitsPerPage: "12" })
  )
    .filter(({ title }) => /who is hiring/i.test(title ?? ""))
    .slice(0, months);
  if (!threads.length) throw new CrawlError("unreadable", "No hiring thread was found.");
  const posts = [];
  for (const thread of threads)
    for (const hit of await hits("search", {
      tags: `comment,story_${thread.objectID}`,
      query,
      hitsPerPage: "100",
    })) {
      // Replies are talk about a post, not a post.
      if (String(hit.parent_id) !== thread.objectID) continue;
      const text = htmlToText(hit.comment_text ?? "");
      const [name, ...rest] = text.split("\n")[0]!.split("|");
      const company = oneLine((name ?? "").replace(/\(.*?\)|https?:\S+/g, ""));
      if (!rest.length || !company || company.length > 60) continue;
      posts.push({
        company,
        text,
        // The visible text shortens long addresses; the link does not.
        website: linksOf(hit.comment_text ?? "", "https://news.ycombinator.com/")[0]?.url ?? null,
        author: hit.author ?? "",
        at: hit.created_at,
        url: `https://news.ycombinator.com/item?id=${hit.objectID}`,
      });
    }
  return posts;
}

const Org = z.object({
  login: z.string(),
  html_url: z.string(),
  name: z.string().nullish(),
  blog: z.string().nullish(),
});
const Person = z.object({
  login: z.string(),
  html_url: z.string(),
  name: z.string().nullish(),
  bio: z.string().nullish(),
});

export async function findLeads(app: App, company: string, role: string): Promise<Gathered<Lead>> {
  const key = companyKey(company);
  const github = async (): Promise<Lead[]> => {
    const get = async (path: string) =>
      JSON.parse((await app.pages.load(`${GITHUB}${path}`, { maxAgeMs: DAY })).body);
    const found = await get(
      `/search/users?q=${encodeURIComponent(`${company} type:org`)}&per_page=5`,
    );
    const { items } = z.object({ items: z.array(z.object({ login: z.string() })) }).parse(found);
    for (const { login } of items.slice(0, 3)) {
      const org = Org.parse(await get(`/orgs/${login}`));
      if (companyKey(org.name ?? "") !== key && companyKey(org.login) !== key) continue;
      const members = z
        .array(z.object({ login: z.string() }))
        .parse(await get(`/orgs/${login}/public_members?per_page=30`));
      const leads: Lead[] = [];
      for (const member of members.slice(0, 6)) {
        const person = Person.parse(await get(`/users/${member.login}`));
        leads.push({
          name: person.name || person.login,
          url: person.html_url,
          about: clip(noMail(oneLine(person.bio ?? "")), 160),
          why: `Public member of the GitHub organisation ${org.login}${org.blog ? ` (${org.blog})` : ""}`,
          source: "GitHub",
        });
      }
      return leads;
    }
    return [];
  };
  const hn = async (): Promise<Lead[]> =>
    (await hiringPosts(app, company, 3))
      .filter((post) => companyKey(post.company) === key && post.author)
      .map((post) => ({
        name: post.author,
        url: `https://news.ycombinator.com/user?id=${post.author}`,
        about: clip(noMail(oneLine(post.text)), 160),
        why: `Posted the company's hiring notice on ${iso(Date.parse(post.at)).slice(0, 10)}: ${post.url}`,
        source: "Hacker News",
      }));
  const profiles = async (): Promise<Lead[]> => {
    const hits = [];
    for (const what of new Set([role || "recruiter", "recruiter"]))
      hits.push(...(await searchWeb(app.config, `site:linkedin.com/in "${company}" ${what}`)));
    return hits
      .filter(
        (hit) =>
          /linkedin\.com\/in\//.test(hit.url) &&
          `${hit.title} ${hit.snippet}`.toLowerCase().includes(company.toLowerCase()),
      )
      .map((hit) => ({
        name: hit.title.split(/\s[-–|]\s/)[0]!,
        url: hit.url,
        about: clip(noMail(hit.snippet), 160),
        why: `Search result that names ${company}: "${clip(hit.title, 100)}"`,
        source: "web search",
      }));
  };
  const { rows, failed } = await gather({
    "Hacker News": hn,
    GitHub: github,
    ...(canSearch(app.config) ? { "Web search": profiles } : {}),
  });
  const wanted = role.toLowerCase();
  const seen = new Set<string>();
  return {
    failed,
    rows: rows
      .filter(({ url }) => (seen.has(url) ? false : seen.add(url)))
      .sort(
        (a, b) =>
          Number(Boolean(wanted) && b.about.toLowerCase().includes(wanted)) -
          Number(Boolean(wanted) && a.about.toLowerCase().includes(wanted)),
      ),
  };
}
