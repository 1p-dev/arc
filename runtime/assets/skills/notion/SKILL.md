---
name: notion
description: "Create and manage Notion pages, databases, and blocks via the Notion API. Activate when the user says: create a Notion page, add to my Notion database, update Notion, search my Notion workspace."
tier: deferred
tags: [notion, notes, database, pages, wiki, docs]
homepage: https://developers.notion.com
metadata:
  {
    "player-one": { "summary": "Searching, reading, creating and updating Notion pages, databases (data sources), their rows and properties, and blocks through the Notion API, with the token held in the Vault. For any agent when the operator names Notion or their Notion workspace; Obsidian vaults are `obsidian`.", "emoji": "📝", "requires": { "bins": ["curl"] } },
  }
---

# notion

Use the Notion API to create/read/update pages, data sources (databases), and blocks.

## Setup

1. Create an integration at https://notion.so/my-integrations
2. Share target pages/databases with your integration (click "..." → "Connect to" → your integration name).
3. Load `vault-use`. Search for the Notion item, or collect the token through a `secret` field in a `form` card.
4. Run each request through `player-one-vault`, using the returned command reference in the bearer header. An existing grant works immediately; otherwise request access with `oc_vault`.

## API Basics

All requests need:

```bash
player-one-vault curl -X GET "https://api.notion.com/v1/..." \
  -H 'Authorization: Bearer vault:{item-id}' \
  -H "Notion-Version: 2025-09-03" \
  -H "Content-Type: application/json"
```

> **Note:** The `Notion-Version` header is required. This skill uses `2025-09-03` (latest). In this version, databases are called "data sources" in the API.

## Common Operations

**Search for pages and data sources:**

```bash
player-one-vault curl -X POST "https://api.notion.com/v1/search" \
  -H 'Authorization: Bearer vault:{item-id}' \
  -H "Notion-Version: 2025-09-03" \
  -H "Content-Type: application/json" \
  -d '{"query": "page title"}'
```

**Get page:**

```bash
player-one-vault curl "https://api.notion.com/v1/pages/{page_id}" \
  -H 'Authorization: Bearer vault:{item-id}' \
  -H "Notion-Version: 2025-09-03"
```

**Get page content (blocks):**

```bash
player-one-vault curl "https://api.notion.com/v1/blocks/{page_id}/children" \
  -H 'Authorization: Bearer vault:{item-id}' \
  -H "Notion-Version: 2025-09-03"
```

**Create page in a data source:**

```bash
player-one-vault curl -X POST "https://api.notion.com/v1/pages" \
  -H 'Authorization: Bearer vault:{item-id}' \
  -H "Notion-Version: 2025-09-03" \
  -H "Content-Type: application/json" \
  -d '{
    "parent": {"database_id": "xxx"},
    "properties": {
      "Name": {"title": [{"text": {"content": "New Item"}}]},
      "Status": {"select": {"name": "Todo"}}
    }
  }'
```

**Query a data source (database):**

```bash
player-one-vault curl -X POST "https://api.notion.com/v1/data_sources/{data_source_id}/query" \
  -H 'Authorization: Bearer vault:{item-id}' \
  -H "Notion-Version: 2025-09-03" \
  -H "Content-Type: application/json" \
  -d '{
    "filter": {"property": "Status", "select": {"equals": "Active"}},
    "sorts": [{"property": "Date", "direction": "descending"}]
  }'
```

**Create a data source (database):**

```bash
player-one-vault curl -X POST "https://api.notion.com/v1/data_sources" \
  -H 'Authorization: Bearer vault:{item-id}' \
  -H "Notion-Version: 2025-09-03" \
  -H "Content-Type: application/json" \
  -d '{
    "parent": {"page_id": "xxx"},
    "title": [{"text": {"content": "My Database"}}],
    "properties": {
      "Name": {"title": {}},
      "Status": {"select": {"options": [{"name": "Todo"}, {"name": "Done"}]}},
      "Date": {"date": {}}
    }
  }'
```

**Update page properties:**

```bash
player-one-vault curl -X PATCH "https://api.notion.com/v1/pages/{page_id}" \
  -H 'Authorization: Bearer vault:{item-id}' \
  -H "Notion-Version: 2025-09-03" \
  -H "Content-Type: application/json" \
  -d '{"properties": {"Status": {"select": {"name": "Done"}}}}'
```

**Add blocks to page:**

```bash
player-one-vault curl -X PATCH "https://api.notion.com/v1/blocks/{page_id}/children" \
  -H 'Authorization: Bearer vault:{item-id}' \
  -H "Notion-Version: 2025-09-03" \
  -H "Content-Type: application/json" \
  -d '{
    "children": [
      {"object": "block", "type": "paragraph", "paragraph": {"rich_text": [{"text": {"content": "Hello"}}]}}
    ]
  }'
```

## Property Types

Common property formats for database items:

- **Title:** `{"title": [{"text": {"content": "..."}}]}`
- **Rich text:** `{"rich_text": [{"text": {"content": "..."}}]}`
- **Select:** `{"select": {"name": "Option"}}`
- **Multi-select:** `{"multi_select": [{"name": "A"}, {"name": "B"}]}`
- **Date:** `{"date": {"start": "2024-01-15", "end": "2024-01-16"}}`
- **Checkbox:** `{"checkbox": true}`
- **Number:** `{"number": 42}`
- **URL:** `{"url": "https://..."}`
- **Email:** `{"email": "a@b.com"}`
- **Relation:** `{"relation": [{"id": "page_id"}]}`

## Key Differences in 2025-09-03

- **Databases → Data Sources:** Use `/data_sources/` endpoints for queries and retrieval
- **Two IDs:** Each database now has both a `database_id` and a `data_source_id`
  - Use `database_id` when creating pages (`parent: {"database_id": "..."}`)
  - Use `data_source_id` when querying (`POST /v1/data_sources/{id}/query`)
- **Search results:** Databases return as `"object": "data_source"` with their `data_source_id`
- **Parent in responses:** Pages show `parent.data_source_id` alongside `parent.database_id`
- **Finding the data_source_id:** Search for the database, or call `GET /v1/data_sources/{data_source_id}`

## Notes

- Page/database IDs are UUIDs (with or without dashes)
- The API cannot set database view filters — that's UI-only
- Rate limit: ~3 requests/second average, with `429 rate_limited` responses using `Retry-After`
- Append block children: up to 100 children per request, up to two levels of nesting in a single append request
- Payload size limits: up to 1000 block elements and 500KB overall
- Use `is_inline: true` when creating data sources to embed them in pages
