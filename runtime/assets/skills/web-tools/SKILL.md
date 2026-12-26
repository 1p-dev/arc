---
name: web-tools
description: "Which web tool to pick: `web_fetch` for a known URL, `curl` for headers or raw responses, `web_search`, Keiro search, research, answer and crawl, or a real browser, and an API before browser scanning. Needed only when the task itself involves searching, fetching or scraping the web, not when it merely mentions a website."
metadata:
  {"player-one": {"emoji": "🌐", "always": true}}
disable-model-invocation: true
tier: deferred
---

# Web Tools Reference

Quick guide to your web search, research, and browsing capabilities. Pick the lightest tool that gets the job done.

## Tool Overview

| Tool | Needs API Key | Best For | Speed |
|------|:---:|---|:---:|
| `web_fetch` | No | Fetching a known URL, reading a page, a quick is-it-there check | Fast |
| `curl` via `exec` | No | Status, headers, redirects, raw HTML or JSON, non-GET, auth, file downloads | Fast |
| `web_search` | No (a connected search provider, else DuckDuckGo) | Quick web search queries | Fast |
| Keiro `/search` | KEIRO_API_KEY | Web search with content extraction | Medium |
| Keiro `/research` | KEIRO_API_KEY | Deep multi-source research with summaries | Slow |
| Keiro `/answer` | KEIRO_API_KEY | Direct AI answer with sources | Medium |
| Keiro `/web-crawler` | KEIRO_API_KEY | Scrape a single URL (handles JS) | Medium |
| Playwright | No | Full browser: screenshots, SPAs, forms, JS-heavy sites | Slow |

## Decision Tree

1. **Fetching a known URL, or checking whether something is on a page?** Use `web_fetch`. Simplest option.
2. **Inspecting or interacting rather than reading?** Status code, headers, redirect chain, raw markup or JSON exactly as served, a non-GET, custom headers or auth, a file to disk, or debugging TLS/DNS: `curl -sSL -D - <url> | head -c 20000` via `exec`, and `grep` for the one thing you are checking. Raw HTML of a normal page is around ten times the tokens of the `web_fetch` extract, so only pull it when the markup itself is the question.
3. **Quick search, just need results?** Use `web_search` or Keiro `/search-engine`. `web_search` runs on the search provider connected on the Accounts page (Admin → Accounts & Pools); with none connected it searches DuckDuckGo and its answer says so, which is the moment to suggest the operator connect one there.
4. **Search + need page content extracted?** Use Keiro `/search` or `/search-pro`.
5. **Deep research across multiple sources?** Use Keiro `/research` or `/research-pro`.
6. **Direct answer to a question?** Use Keiro `/answer`.
7. **Need to interact with a page (click, fill forms, screenshot)?** Use Playwright.
8. **JS-rendered page that `web_fetch` cannot read?** Use Keiro `/web-crawler` or Playwright.
9. **`web_search` missing from your tools, or failing?** Use `web_fetch` for known URLs. For search, fall back to Playwright with Brave Search (expect CAPTCHAs).

## Quick looks and API-first scans

Moved from the base prompt (nano-misc) on 2026-11-07.

- Quick look at a webpage -- does it load, what does it say, is a thing on it → `web_fetch`. One call, clean text, a fraction of the tokens of raw HTML. Do not open a browser for it; that is for pages needing JS, a login or a click. Headers, status or raw markup → `curl` (step 2 above).
- Prefer API-based scans. Before assigning browser scanning, use an API equivalent when available. If finding one needs investigation, tell the customer that browser work is less reliable and uses substantial memory, then ask whether they want the API route explored first.

## Keiro API

Base URL: `https://kierolabs.space/api`

Load `vault-use`, find the Keiro item and put its command reference directly in the JSON argument to `player-one-vault`:

```bash
player-one-vault curl -X POST https://kierolabs.space/api/search \
  -H "Content-Type: application/json" \
  -d '{"apiKey":"vault:{item-id}","query":"your query","cache_search":true}'
```

Key endpoints:
- `POST /search` -- search + extract content (1 credit)
- `POST /search-pro` -- enhanced search, more results (1.5 credits)
- `POST /research` -- deep research with summary (2 credits)
- `POST /research-pro` -- maximum depth research (3 credits)
- `POST /answer` -- AI answer with sources (5 credits)
- `POST /web-crawler` -- scrape a single URL
- `POST /search-engine` -- fast results list, no extraction (cheapest)

Use `cache_search: true` to save credits on repeated queries. Response includes `creditsRemaining`.

For full documentation, read the `keiro` skill.

## Playwright

Headless Chromium browser. No API key needed. Use for:
- Screenshots and PDFs
- JS-heavy pages that other tools cannot render
- Form filling and interaction
- Web search fallback (via Brave Search URL)

For full documentation, read the `playwright` skill.

## Tips

- **Start cheap.** `web_fetch` answers most "what does it say / is it there" questions and `curl` answers the rest; reach for Keiro or Playwright only when they cannot.
- **Cache searches.** Always pass `cache_search: true` to Keiro.
- **Close browsers.** Always close Playwright browsers in a `finally` block.
- **Combine tools.** Use Keiro to find URLs, then `web_fetch` or Playwright to dig deeper.
