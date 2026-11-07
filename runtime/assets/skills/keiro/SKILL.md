---
name: keiro
tags: [keiro, search, web-search, research, scrape, crawl, answers, sources, drift, remem, extraction]
description: "Web search, research, scraping and AI answers through the Keiro API: search results, deep research with extracted content, page crawling, and answers with sources, plus Drift (context-aware, learning search) and Remem (memory search). A richer alternative to the built-in web search and fetch tools."
disable-model-invocation: true
metadata:
  player-one:
    summary: "Web search, deep research with extracted content, page crawling and answers with sources through the Keiro API, plus its Drift and Remem search. Applies when the user asks for Keiro or a richer alternative to the built-in web_search and web_fetch. Needs a Keiro API key from the vault."
---

# Keiro Web Search & Research API

## API Base

`https://kierolabs.space/api`

## Authentication

Keiro expects `apiKey` in the JSON body for most calls. Load `vault-use`, find the item and run authenticated requests through `player-one-vault` with its literal `vault:{item-id}` command reference. An existing grant works immediately; otherwise request access with `oc_vault`. Existing ENV or file-based setups should load `heal-vault-migration`.

Manage API keys at: https://www.keirolabs.cloud/dashboard/keys

## SDKs

Typed libraries are available for Python and JavaScript:

- **Python SDK:** https://www.keirolabs.cloud/docs/sdk/python
- **JavaScript SDK:** https://www.keirolabs.cloud/docs/sdk/javascript

## Endpoints

### Health (`GET /health`)

Check whether the API server is running.

```bash
curl https://kierolabs.space/api/health
```

No authentication required.

### Search (`POST /search`)

Basic web search with content extraction from results.

```bash
player-one-vault curl -X POST https://kierolabs.space/api/search \
  -H "Content-Type: application/json" \
  -d '{"apiKey":"vault:{item-id}","query":"your query","cache_search":true}'
```

| Parameter | Type | Required | Description |
|---|---|---|---|
| apiKey | string | Yes | Keiro API key |
| query | string | Yes | Search query string |
| cache_search | boolean | No | Enable caching for faster repeated searches |
| included_urls | string[] | No | Restrict to specific URLs/domains |

### Search Pro (`POST /search-pro`)

Enhanced search with more extractions, metadata, and related queries. Same parameters as Search.

### Research (`POST /research`)

Deep research: searches, extracts content from multiple sources, returns a summary with key points.

```bash
player-one-vault curl -X POST https://kierolabs.space/api/research \
  -H "Content-Type: application/json" \
  -d '{"apiKey":"vault:{item-id}","query":"your research topic","cache_search":true}'
```

Same parameters as Search.

### Research Pro (`POST /research-pro`)

Enhanced research with more sources and detailed analysis. Same parameters as Search.

### Answer (`POST /answer`)

AI-generated answer with sources. Returns `data.answer` string.

```bash
player-one-vault curl -X POST https://kierolabs.space/api/answer \
  -H "Content-Type: application/json" \
  -d '{"apiKey":"vault:{item-id}","query":"your question"}'
```

| Parameter | Type | Required | Description |
|---|---|---|---|
| apiKey | string | Yes | Keiro API key |
| query | string | Yes | Question to answer |

### Web Crawler (`POST /web-crawler`)

Scrape and extract structured content from a URL.

```bash
player-one-vault curl -X POST https://kierolabs.space/api/web-crawler \
  -H "Content-Type: application/json" \
  -d '{"apiKey":"vault:{item-id}","url":"https://example.com"}'
```

| Parameter | Type | Required | Description |
|---|---|---|---|
| apiKey | string | Yes | Keiro API key |
| url | string | Yes | URL to crawl |

### Search Engine (`POST /search-engine`)

Quick search results without content extraction (fastest, cheapest).

```bash
player-one-vault curl -X POST https://kierolabs.space/api/search-engine \
  -H "Content-Type: application/json" \
  -d '{"apiKey":"vault:{item-id}","query":"your query","top_n":10}'
```

| Parameter | Type | Required | Description |
|---|---|---|---|
| apiKey | string | Yes | Keiro API key |
| query | string | Yes | Search query |
| top_n | number | No | Max results, 1-100 (default 10) |
| type | string | No | general, images, videos, news, science, social, music, files, maps |
| language | string | No | ISO 639-1 code (default "en") |
| region | string | No | ISO 3166-1 alpha-2 code |
| time_range | string | No | day, week, month, year |

### Memory Search (`POST /memory-search`)

Search across stored memories (part of the Remem feature). Documentation for this endpoint and the broader Remem system is available at https://www.keirolabs.cloud/docs/remem.

### Batch Endpoints (free, requires >1000 credits)

- `POST /batch-search` -- queued search, 2 results, ~7s delay
- `POST /batch-research` -- queued research, 4 results, ~7s delay

Same parameters as their non-batch equivalents. No credit cost but requires a minimum credit balance.

## Response Structure

All search/research endpoints return:

```json
{
  "data": {
    "query": "...",
    "search_results": [{"title", "url", "snippet"}],
    "extracted_content": [
      {
        "title": "...",
        "url": "...",
        "content": "...",
        "content_length": 1234,
        "links": [],
        "method_used": "...",
        "success": true
      }
    ],
    "summary_text": "...",
    "answer": "..."
  },
  "creditsRemaining": 12345
}
```

The `answer` field appears only on the `/answer` endpoint. The `summary_text` field appears on research endpoints.

## Error Handling

All endpoints return consistent error objects:

| Status | Meaning | Response Body |
|---|---|---|
| 400 | Missing or invalid parameters | `{"error": "Missing required parameter", "statusCode": 400}` |
| 401 | Invalid or missing API key | `{"error": "Invalid API key", "statusCode": 401}` |

---

## Drift: Context-Aware Search

Drift provides personalised, stateful search. Create isolated workspaces with persistent rules, preferred domains, and a learning system that adapts results based on feedback.

**Concept:** unlike standard search, Drift checks every result against your context rules, scores results using an auto-scoring system, and re-ranks them based on learned preferences.

### Drift Search Endpoints

All Drift search endpoints require `apiKey`, `drift_id` (workspace ID), and `query`.

| Endpoint | Credits | Default topN | Description |
|---|---|---|---|
| POST /drift/search | 1 | 2 | Quick search with drift context |
| POST /drift/search-pro | 1.5 | 3 | Enhanced search, more results |
| POST /drift/research | 2 | 4 | Deep research mode |
| POST /drift/research-pro | 3 | 5 | Maximum depth research |
| POST /drift/answer | 5 | 5 | AI-generated answer with sources |

```bash
player-one-vault curl -X POST https://kierolabs.space/api/drift/search \
  -H "Content-Type: application/json" \
  -d '{"apiKey":"vault:{item-id}","query":"React hooks best practices","drift_id":"YOUR_WORKSPACE_ID","topN":10}'
```

| Parameter | Type | Required | Description |
|---|---|---|---|
| apiKey | string | Yes | Keiro API key |
| drift_id | string | Yes | Workspace ID |
| query | string | Yes | Search query |
| topN | number | No | Max results (default 10, varies by endpoint) |

### Drift Response Fields

| Field | Type | Description |
|---|---|---|
| data.results[] | array | Ranked search results |
| result.url | string | Result URL |
| result.title | string | Result title |
| result.score | float | Relevance score (0-1) |
| result.signals | object | Auto-scoring signal breakdown |
| drift.episode_id | string | Episode ID (use for feedback submission) |
| drift.blocked_filtered | integer | Count of results filtered by blocked rules |
| drift.priority_boosted | integer | Count of results boosted by priority rules |
| creditsRemaining | number | Remaining API credits |

### Workspace Management

| Method | Endpoint | Description |
|---|---|---|
| GET | /drift/api/workspaces | List all workspaces for this API key |
| POST | /drift/api/workspaces | Create a workspace (`name` required, `description` optional) |
| GET | /drift/api/workspaces/:id | Get workspace details, domains, settings, episode count |

Keiro uses `apiKey` as a query parameter for GET requests and in the body for POST. For GET, use `player-one-vault curl --get --data-urlencode 'apiKey=vault:{item-id}' ...` so curl performs the URL encoding.

Dashboard: https://www.keirolabs.cloud/dashboard/drift

### Domain Control

Control which domains are filtered or boosted within a workspace.

| Endpoint | Description |
|---|---|
| POST /drift/api/workspaces/:id/block | Block a domain from results |
| POST /drift/api/workspaces/:id/unblock | Remove a domain block |
| POST /drift/api/workspaces/:id/prioritize | Boost a domain in results |
| POST /drift/api/workspaces/:id/unprioritize | Remove domain priority |

Block/prioritize parameters:

| Parameter | Type | Required | Description |
|---|---|---|---|
| apiKey | string | Yes | Keiro API key |
| domain | string | Yes | Domain name (e.g. "spam-site.com") |
| reason | string | No | Why you are blocking/prioritising |
| episode_id | string | No | Link to a search episode |
| source_url | string | No | Specific URL that prompted this action |

### Feedback & Analytics

Submit feedback on search results to train the learning system.

**POST /drift/api/workspaces/:id/feedback**

| Parameter | Type | Required | Description |
|---|---|---|---|
| apiKey | string | Yes | Keiro API key |
| episode_id | string | Yes | Episode ID from a search response |
| outcome | string | Yes | "success", "failure", "mixed", "block", or "pending" |
| source_url | string | No | Target a specific source URL |

**GET /drift/api/workspaces/:id/history** -- recent search episodes with blocked/boosted counts and feedback. Optional `limit` parameter (default 50).

**GET /drift/api/workspaces/:id/stats** -- aggregated statistics: total searches, blocked filtered, priority boosts, source counts.

**GET /drift/api/workspaces/:id/preferences** -- learned preferences including vibe profile, signal modifiers, domain reputation, and blocked patterns.

### Learning System

Drift learns from feedback to improve results over time across four dimensions:

| Type | Description | Example |
|---|---|---|
| Vibe profile | User preference dimensions (0-1 scale) | technical: 0.8, concise: 0.6 |
| Signal modifiers | Per-signal weight adjustments | semantic_density: +0.1 |
| Domain reputation | Trust score per domain | stackoverflow.com: 0.9 |
| Blocked patterns | Auto-learned filter patterns | commercial_ratio > 0.8 -- hide |

**Vibe archetypes:** Developer (code/docs), Quick Answers (short/direct), Academic (.edu/papers), Official (.gov/official docs), Trending (recent content).

---

## Remem: Memory Search

Remem provides persistent memory and recall across sessions. Documentation is at https://www.keirolabs.cloud/docs/remem. The `/memory-search` endpoint is listed above.

(Remem docs could not be crawled; content is JS-rendered. Consult the docs URL directly for full details.)

---

## When to Use Which

- **search-engine** -- fast results list, no extraction (similar to web_search)
- **search / search-pro** -- results plus extracted page content
- **research / research-pro** -- deep multi-source research with summaries
- **answer** -- direct AI answer to a question
- **web-crawler** -- scrape a single URL (similar to web_fetch but with better JS handling)
- **batch-*** -- high volume, free but queued
- **drift/*** -- when you need personalised, context-aware search with learning
- **memory-search** -- recall from stored memories (Remem)

## Tips

- Use `cache_search: true` for repeated or similar queries (saves credits on cached results).
- Use `included_urls` to restrict search to specific domains.
- Drift workspaces isolate search contexts: create separate workspaces for different projects.
- Submit Drift feedback after searches to improve future results.
- Credits are shown in every response via `creditsRemaining`.

## Support

Contact: team@keirolabs.cloud
