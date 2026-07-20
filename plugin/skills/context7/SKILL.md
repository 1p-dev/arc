---
name: context7
description: "Pull current, version-accurate documentation for any external library, framework, SDK, API, CLI tool, or cloud service from Context7, instead of answering from training memory that may be stale or out of date. Reach for this whenever the missing piece is real third-party docs: API syntax, config options, setup and install steps, version or migration changes, a library-specific error, or a working example. Activate on: how do I use the X API, latest config for Y, what changed in version Z of this SDK, find the docs for this library, how do I set up this tool, understand this external service. Resolves a Context7 library id, then queries focused docs. Not for general programming, refactoring, writing a script from scratch, or your own business logic."
tier: deferred
tags: [context7, documentation, api-docs, sdk, library, framework, external-api, current-docs, mcp, reference]
homepage: https://context7.com
metadata: { "openclaw": { "emoji": "📚" } }
---

# context7

Context7 is a hosted MCP server that returns **current, version-specific documentation** for external software: libraries, frameworks, SDKs, APIs, CLI tools, cloud services. Use it whenever the missing piece is up-to-date third-party docs your training data may not reflect, rather than answering from memory.

**Use it for:** API syntax, configuration, setup/install steps, version and migration notes, library-specific debugging, an error from a named tool, current examples.

**Don't use it for:** general programming, refactoring, writing a script from scratch, your own business logic, or code review — none of those need external docs. If you already know the answer and it isn't version-sensitive, just answer.

Install when needed.

## The two tools

Call them in order. Don't call either more than 3 times for one question.

1. `resolve-library-id` — turn a product name into a Context7 library id. Skip only if the user already gave one like `/vercel/next.js`.
   `{ "libraryName": "Next.js", "query": "official Next.js docs for middleware configuration" }`
   Returns candidate ids with descriptions, snippet counts, source reputation, version coverage. Pick the **official, high-reputation** match with the best snippet and version coverage. If it's ambiguous, say which you chose and why.

2. `query-docs` — fetch docs for the chosen id. Make the query specific: name the task, version, framework area, API surface, or exact error.
   `{ "libraryId": "/vercel/next.js", "query": "How do I configure middleware matching? Include current syntax." }`

**Never send** secrets, credentials, proprietary code, private customer data, or large code dumps in a `query` — Context7 is an external service.

## Reaching it on this platform

Two ways, best first.

**1. Via `mcporter`** — the platform's MCP CLI handles the MCP session and SSE framing for you. It's baked into the image (`/usr/local/bin/mcporter`). Use the **ad-hoc flag form** below: the `server.tool` selector and bare-URL forms do **not** work for Context7 because the tool names are hyphenated, and `list` takes `--json` while `call` takes `--output text` (verified on a live tenant, 2026-06-21).
```bash
# discover the two tools
mcporter list --http-url https://mcp.context7.com/mcp --name context7 --schema --json
# resolve a library id, then query its docs
mcporter call --http-url https://mcp.context7.com/mcp --name context7 --tool resolve-library-id \
  --args '{"libraryName":"Next.js","query":"middleware configuration docs"}' --output text
mcporter call --http-url https://mcp.context7.com/mcp --name context7 --tool query-docs \
  --args '{"libraryId":"/vercel/next.js","query":"middleware matching, current syntax"}' --output text
```
If `mcporter` isn't on `PATH` (older image or a bare-metal host), install it once — it persists: `npm install -g mcporter` lands in the PVC toolbox (`$NPM_CONFIG_PREFIX` = `/data/state/tools/npm`) and survives restarts and image rolls. Run `hash -r` afterwards before `command -v mcporter`, as the shell caches a negative lookup. (If you ever see `/data/tools/npm` instead of `/data/state/tools/npm`, that's the old container overlay — wiped on the next roll, so reinstall after.)

**2. Raw HTTP** — the dependency-free fallback: `curl` ships in the image, so this always works with nothing to install. Context7 speaks HTTP MCP over SSE, so every response body is an `event-stream` frame: parse the `data:` line, never the whole body. Handshake: `initialize` (no session header — it mints one) → read `MCP-Session-Id` from the response headers → `notifications/initialized` with that id → `tools/call` with the same id.
```bash
URL=https://mcp.context7.com/mcp
HDR=$(mktemp)
curl -sS -D "$HDR" -o /dev/null -X POST "$URL" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"easy-context7","version":"0.1.0"}}}'
SID=$(awk 'BEGIN{IGNORECASE=1}/^mcp-session-id:/{gsub(/\r/,"",$2);print $2}' "$HDR")
curl -sS -o /dev/null -X POST "$URL" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' -H "MCP-Session-Id: $SID" \
  --data '{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}'
curl -sS -X POST "$URL" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' -H "MCP-Session-Id: $SID" \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"resolve-library-id","arguments":{"libraryName":"Next.js","query":"middleware docs"}}}' \
  | sed -n 's/^data: //p'
```

Context7 needs no key for normal use. If an authenticated endpoint is ever required, collect the credential through secure user entry and follow `vault-use` with an exact Context7 destination binding. Never place the value in a header, command, environment variable or file yourself.

## Reporting back

Separate what Context7 returned from your own judgement. Give the relevant excerpt, the library id you used, any source URL Context7 included, and a note if the match was ambiguous. For a user-facing answer, drop the library ids and MCP jargon — just give them the working answer.

## Pitfalls

- **Parse the SSE frame.** Responses are `data: {...}` lines, not raw JSON; feeding the whole body to a JSON parser fails.
- **Session id is required** on every raw call after `initialize`, and `notifications/initialized` must come before any `tools/call`.
- **Wrong target.** If the task isn't about a specific external library or tool, Context7 won't help — answer directly.
