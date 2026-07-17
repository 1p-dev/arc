---
name: web-tools
description: "Quick reference for web search, research, scraping, and browsing tools available to agents. Read this to know which tool to pick for web tasks."
metadata:
  {"openclaw": {"emoji": "🌐", "always": true}}
disable-model-invocation: true
tier: deferred
---

# Web Tools Reference

Quick guide to your web search, research, and browsing capabilities. Pick the lightest tool that gets the job done.

## Tool Overview

| Tool | Needs API Key | Best For | Speed |
|------|:---:|---|:---:|
| `web_fetch` | No | Fetching a known URL, reading a page | Fast |
| `web_search` | BRAVE_API_KEY | Quick web search queries | Fast |
| Keiro `/search` | KEIRO_API_KEY | Web search with content extraction | Medium |
| Keiro `/research` | KEIRO_API_KEY | Deep multi-source research with summaries | Slow |
| Keiro `/answer` | KEIRO_API_KEY | Direct AI answer with sources | Medium |
| Keiro `/web-crawler` | KEIRO_API_KEY | Scrape a single URL (handles JS) | Medium |
| Playwright | No | Full browser: screenshots, SPAs, forms, JS-heavy sites | Slow |

## Decision Tree

1. **Fetching a known URL?** Use `web_fetch`. Simplest option.
2. **Quick search, just need results?** Use `web_search` (if BRAVE_API_KEY is set) or Keiro `/search-engine`.
3. **Search + need page content extracted?** Use Keiro `/search` or `/search-pro`.
4. **Deep research across multiple sources?** Use Keiro `/research` or `/research-pro`.
5. **Direct answer to a question?** Use Keiro `/answer`.
6. **Need to interact with a page (click, fill forms, screenshot)?** Use Playwright.
7. **JS-rendered page that `web_fetch` cannot read?** Use Keiro `/web-crawler` or Playwright.
8. **No API keys available?** Use `web_fetch` for known URLs. For search, fall back to Playwright with Brave Search (expect CAPTCHAs).

## Keiro API

Base URL: `https://kierolabs.space/api`

Authentication is brokered. Load `vault-use` and use an approved proxy binding with JSON-pointer injection at `/apiKey` and harmless alias `KEIRO_API_KEY`; run the command through `exec` with that binding ID.

```bash
curl -X POST https://kierolabs.space/api/search \
  -H "Content-Type: application/json" \
  -d "{\"apiKey\":\"$KEIRO_API_KEY\",\"query\":\"your query\",\"cache_search\":true}"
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

- **Start cheap.** Try `web_fetch` or `web_search` before reaching for Keiro or Playwright.
- **Cache searches.** Always pass `cache_search: true` to Keiro.
- **Close browsers.** Always close Playwright browsers in a `finally` block.
- **Combine tools.** Use Keiro to find URLs, then `web_fetch` or Playwright to dig deeper.
