# WebCrawler

A self-hosted web extraction and monitoring engine, exposed as an MCP server.
AI agents call it when they need the web: to read a page, find jobs at a
company, or read one posting with proof for every field.

**Built on [Crawlee](https://github.com/apify/crawlee)** (Apache-2.0), Apify's
crawling library. This project adds what an agent needs on top of a crawler:

- small MCP tools whose results fit a small model's context
- a private-address block and per-host pauses on every request
- employers' own job feeds, structured data and page rules, tried in that order
- a quote, source, time, method and confidence for every field
- a memory of each site, so a failed read is never reported as "no jobs"

It is under construction. `scrape`, `find_jobs` and `extract_job` work today.

## Start

Needs Node 22.12 or later.

    npm install
    npm run build
    node dist/cli.js stdio

An MCP client starts it like this:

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

`WEBCRAWLER_TOOLS` is `all` (the default), `core`, or tool names separated by
commas. Every other setting is listed in [src/config.ts](src/config.ts).

Try one tool from the command line:

    npx tsx bench/call.ts find_jobs '{"company":"GitLab","limit":3}'

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
