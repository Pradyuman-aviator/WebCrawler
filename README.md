# WebCrawler

A self-hosted web extraction and monitoring engine, exposed as an MCP server.
AI agents call it when they need the web: to read a page, find the jobs at a
company, or read one posting with proof for every field.

**Built on [Crawlee](https://github.com/apify/crawlee)** (Apache-2.0), Apify's
crawling library.

| Crawlee does                                        | This project adds                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------ |
| Crawl queues, retries and concurrency               | MCP tools whose results fit a small model's context                      |
| Saved queues, so a killed crawl goes on             | A private-address block and one polite pace per host, on every request   |
| Opening, sharing and closing browsers               | Employers' own feeds, structured data and learned page rules, in order   |
| Reading robots.txt and sitemaps                     | A quote, source, time, method and confidence for every field             |
|                                                     | A memory of each site, so a failed read is never reported as "no jobs"   |

## Start

Needs Node 22.12 or later. Pages that need a browser use the Chrome, Edge or
Chromium already on the computer. Nothing else is required, and there are no
paid services. In a copy of this repository:

    npm install
    npm run build

**Over stdio**, the client starts the server itself:

```json
{
  "mcpServers": {
    "webcrawler": {
      "command": "node",
      "args": ["/path/to/WebCrawler/dist/cli.js", "stdio"],
      "env": { "WEBCRAWLER_TOOLS": "core" }
    }
  }
}
```

**Over HTTP**, start it once and point clients at `http://127.0.0.1:3333/mcp`:

    node dist/cli.js http

HTTP has no login. It listens on this computer only and refuses requests from
other hosts and from web pages. Do not put it on a network.

Try one tool from the command line:

    npx tsx bench/call.ts find_jobs '{"company":"GitLab","limit":3}'

## Tools

The six in bold are the `core` set, meant for small models.

| Tool                                      | What it does                                                |
| ----------------------------------------- | ----------------------------------------------------------- |
| **`search_web`**                          | Searches the web through your own SearXNG                   |
| **`scrape`**, `batch_scrape`              | One page, or up to 20, as clean text                        |
| `map`, `crawl`, `crawl_status`            | A site's addresses, or many of its pages                    |
| `extract`                                 | Named facts from any page, each with a quote                |
| `verify`                                  | Whether words really are on a page                          |
| `monitor`, `diff`                         | Changes on a page                                           |
| **`find_career_page`**                    | The page where a company lists its jobs                     |
| **`find_jobs`**                           | Open jobs of one company, or of every saved one             |
| **`extract_job`**, **`check_job_status`** | One posting's fields, and whether it is still open          |
| `check_eligibility`                       | A posting's written demands against facts about a person    |
| `extract_questions`                       | The questions on a public application form                   |
| `detect_duplicate`                        | Whether two postings are one opening                        |
| `discover_companies`, `monitor_company`   | Companies that are hiring, and what is new at one           |
| `find_referral_leads`                     | Public profiles of people at a company                      |
| `site_memory`                             | How a source is read, its failures, and older rule versions |

Every result has a `status`. Only `empty` means that the source itself says
there is nothing. `partial`, `suspicious`, `failed` and `needs_user` say what
went wrong, and `next` says what to do about it.

## How a source is read

1. The employer's public feed: Greenhouse, Lever, Ashby or Workday.
2. Structured data in the page (JSON-LD).
3. Rules learned for that site. They are tested on saved copies before use,
   replaced when the layout changes, and rolled back when a new set is worse.
4. A browser, when plain HTML is not enough.
5. A local model, for what is left. Its answer counts only when the quote it
   gives is really on the page.

The model is optional. With [Ollama](https://ollama.com) off, fields that need
it stay unknown.

## Settings

Set them as environment variables. The full list is in
[src/config.ts](src/config.ts).

| Variable                   | Default                  | Meaning                                         |
| -------------------------- | ------------------------ | ----------------------------------------------- |
| `WEBCRAWLER_TOOLS`         | `all`                    | `all`, `core`, or tool names with commas        |
| `WEBCRAWLER_DATA_DIR`      | `.webcrawler` in home    | The database and crawl queues                   |
| `WEBCRAWLER_SEARXNG_URL`   | none                     | Your SearXNG. `search_web` needs it             |
| `WEBCRAWLER_MODEL_ENABLED` | `1`                      | `0` never calls the local model                 |
| `WEBCRAWLER_MODEL`         | `qwen3.5:4b`             | The Ollama model                                |
| `WEBCRAWLER_BROWSER`       | `auto`                   | `off` never opens a browser                     |
| `WEBCRAWLER_HOST_DELAY_MS` | `1000`                   | Shortest pause between requests to one host     |
| `WEBCRAWLER_SCHEDULER`     | `0`                      | `1` checks watched sources in the background    |
| `WEBCRAWLER_HTTP_PORT`     | `3333`                   | The port for `http` mode                        |

## Measured results

Measured on 31 December 2026 with the model switched off. How each number was
made, and what it does not show, is in [bench/README.md](bench/README.md).
"First run" is the score on employers or labels never used while fixing.

| Target                                | First run on unseen data                       | After fixing what it showed    |
| ------------------------------------- | ---------------------------------------------- | ------------------------------ |
| Discovery recall, 95% or more         | **Missed:** 22% of 1,606 jobs, 12 employers    | **Missed:** 37%                |
| Required fields right, 97% or more    | **Missed:** 94.9% of 78 (pay, experience)      | 100% of the same 78            |
| Duplicate precision, 98% or more | **Missed:** 86.7% (6 wrong merges) | 0 wrong merges in 17,857 new pairs. **Missed** at 41.3% when job numbers are hidden |
| Wrong eligibility exclusions, under 1% | **Missed:** 1.6% (10 of 641)                  | None left in the same 641      |
| Unsupported claims, 0                 | 1 of 908                                       | 0 of 938                       |
| Silent failures, 0                    | 1 of 140 faults                                | 0 of 140                       |
| Crash recovery, 100%                  | 20 of 20 killed crawls                         |                                |

The right-hand column mostly repeats data already looked at, so it is
flattering. Discovery is the weak spot, and the figure is mostly about big
sites: Okta, Stripe and Rubrik hold 1,259 of the 1,606 jobs. Eight of the 12
employers were read completely.

## Limits

- Sites that refuse programs or show a human check are not read. The result is
  `failed` or `needs_user`. It never solves CAPTCHAs, signs in, fills forms or
  hides what it is, and it obeys robots.txt.
- SmartRecruiters job lists cannot be read, because robots.txt closes them.
- A list is read for at most 20 pages, then reported as `partial`.
- `search_web` needs your own SearXNG. It has been tested against a stand-in
  only, never a real one.
- Data that a page keeps in its scripts is not read directly. Such pages go
  through the browser.
- Two openings with the same title, place and text look like one job when
  neither has a job number.
- How well a real model does at step 5 has not been measured.
- Eligibility answers are a first filter. Read the quoted line before giving up
  on a job.

## Develop

    npm test            # needs no internet
    npm run typecheck
    npm run lint

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
