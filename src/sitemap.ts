/** Lists a site's addresses from its sitemaps (read by Crawlee) and links. */
import { Sitemap } from "@crawlee/utils";
import { linksOf } from "./content.js";
import { toCrawlError } from "./errors.js";
import { siteOf } from "./jobs/careers.js";
import type { Net } from "./net.js";
import type { Pages } from "./pages.js";

const MOST_FILES = 20;
export type SiteMap = { urls: string[]; from: string[]; cut: boolean };

export async function mapSite(
  net: Net,
  pages: Pages,
  raw: string,
  search: string,
  budgetMs = 45_000,
): Promise<SiteMap> {
  const start = net.checkUrl(raw);
  const until = Date.now() + budgetMs;
  const urls = new Set<string>();
  const from: string[] = [];
  let cut = false;
  let problem: unknown = null;
  try {
    // Huge sites split their sitemap into many files. Some are enough.
    let files = 0;
    const { urls: listed } = await Sitemap.load(await net.sitemaps(start), undefined, {
      httpClient: net.client,
      maxDepth: 3,
      sitemapRetries: 0,
      enqueueStrategy: "same-domain",
      nestedSitemapFilter: () => {
        files += 1;
        cut ||= files > MOST_FILES || Date.now() > until;
        return !cut;
      },
    });
    for (const url of listed) urls.add(url);
    if (urls.size) from.push("sitemap");
  } catch (error) {
    problem = error;
  }
  try {
    const page = await pages.load(start.toString());
    const home = siteOf(page.finalUrl);
    const links = linksOf(page.body, page.finalUrl).filter(({ url }) => siteOf(url) === home);
    for (const { url } of links) urls.add(url);
    if (links.length) from.push("links");
  } catch (error) {
    problem ??= error;
  }
  if (!urls.size && problem) throw toCrawlError(problem);
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const score = (url: string) => {
    const text = decodeURIComponentSafe(url).toLowerCase();
    return words.filter((word) => text.includes(word)).length;
  };
  const found = [...urls];
  return {
    urls: words.length
      ? found
          .map((url) => ({ url, points: score(url) }))
          .filter(({ points }) => points > 0)
          .sort((a, b) => b.points - a.points || a.url.length - b.url.length)
          .map(({ url }) => url)
      : found,
    from,
    cut,
  };
}

function decodeURIComponentSafe(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}
