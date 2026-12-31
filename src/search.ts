/** Web search through the user's own SearXNG. There is no paid fallback. */
import { z } from "zod";
import type { Config } from "./config.js";
import { CrawlError, toCrawlError } from "./errors.js";
import { clip, oneLine } from "./text.js";

export type Hit = { title: string; url: string; snippet: string };
const Answer = z.object({
  results: z.array(
    z.object({ url: z.string(), title: z.string().nullish(), content: z.string().nullish() }),
  ),
  /** Pairs of an engine's name and what went wrong with it. */
  unresponsive_engines: z.array(z.array(z.string())).catch([]).default([]),
});

export const canSearch = (config: Config) => Boolean(config.SEARXNG_URL);

/** The address is a setting, not page data, so it may be on this machine. */
export async function searchWeb(config: Config, query: string, page = 1): Promise<Hit[]> {
  if (!canSearch(config))
    throw new CrawlError(
      "not_configured",
      "Web search is not set up: WEBCRAWLER_SEARXNG_URL is empty.",
      "Tell the user to set WEBCRAWLER_SEARXNG_URL. Without it, use find_career_page or find_jobs with a company name.",
    );
  const url = new URL("search", `${config.SEARXNG_URL.replace(/\/+$/, "")}/`);
  url.search = new URLSearchParams({ q: query, format: "json", pageno: String(page) }).toString();
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    throw new CrawlError(
      "network",
      `SearXNG did not answer (${toCrawlError(error).message}).`,
      "Tell the user to start SearXNG or correct WEBCRAWLER_SEARXNG_URL.",
    );
  }
  if (!response.ok)
    throw new CrawlError(
      "http_error",
      `SearXNG answered ${response.status}.`,
      response.status === 403
        ? "Tell the user to add 'json' to search.formats in SearXNG's settings.yml."
        : "Try again later.",
    );
  const parsed = Answer.safeParse(await response.json().catch(() => null));
  if (!parsed.success)
    throw new CrawlError("unreadable", "SearXNG did not return search results as JSON.");
  const { results, unresponsive_engines: silent } = parsed.data;
  if (!results.length && silent.length)
    throw new CrawlError(
      "network",
      `No search engine answered SearXNG (${silent.map((pair) => pair.join(": ")).join("; ")}).`,
      "This does not mean there are no results. Try again later.",
    );
  return results
    .filter((hit) => /^https?:\/\//.test(hit.url))
    .map((hit) => ({
      title: clip(oneLine(hit.title ?? ""), 150),
      url: hit.url,
      snippet: clip(oneLine(hit.content ?? ""), 300),
    }));
}
