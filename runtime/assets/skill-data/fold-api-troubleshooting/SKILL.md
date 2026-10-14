---
name: fold-api-troubleshooting
parent: fold-api
description: "Diagnose Fold API problems: reachability, safe HTTP status meanings, empty or stale search results, unavailable services and stalled jobs. Health, token usage, pause and indexing controls live in the fold-api-runtime skill."
metadata:
  player-one:
    emoji: "🩺"
tier: deferred
tags: [fold, api, troubleshooting, errors, debugging, tokens, pause]
disable-model-invocation: true
---

# Fold API: troubleshooting

You can only see what the API tells you, so diagnose from the outside in: is it up, are you allowed, does the project have content, is the content fresh.

## Step 0: is the instance even there

```bash
curl -s "$FOLD_URL/health"
```

No auth needed. If this fails to connect, the problem is the URL or the server being down, not your token or query. Check `$FOLD_URL` (right host, right port, default `8765`, `http` vs `https`). Immediately after a Player One or Fold restart, retry health with short backoff for up to about two minutes before declaring it unavailable. Everything below assumes `/health` answers.

## Decode the status code

| Code | Means | Do |
|---|---|---|
| Connection refused / timeout | Server down or wrong URL | Fix `$FOLD_URL`; ask the operator if the instance is running |
| 400 | Bad request body | Usually an empty `query`/`task`, or sending two of `offset`/`head`/`tail` together (they're mutually exclusive). Fix the body |
| 401 | Credential missing, invalid, expired or revoked | Verify with `GET /auth/me`; see the `fold-api-auth` skill |
| 403 | Caller can read the item but cannot perform this mutation, or lacks an administrator-only role | Ask an authorised operator to make the change |
| 404 | Item absent, outside token scope, or outside the user's current read authority | Confirm the intended item without trying to enumerate inaccessible projects |
| 413 / "file too large" | File over 10 MB, or you asked for >5000 lines | Slice with `offset`+`limit` / `head` / `tail` |
| 5xx | Server-side failure (often a provider error mid-request) | Retry once; if it persists it's the operator's problem, e.g. embedding/LLM provider down |

## Search came back empty

Work down this list, cheapest first:

1. **Score too high.** Default `min_score` is 0.4. Drop to 0.25 and retry. This fixes most "nothing found".
2. **Query too terse.** "validateToken" matches summaries poorly. Rephrase as what the code *does*: "function that validates auth tokens". See the `fold-api-search` skill.
3. **Filtering yourself out.** A tight `source` or date range can empty the results. Remove filters and retry. Remember `tags`/`author` on search are ignored, so they're not the cause, but `source` and dates do bite.
4. **Project is empty.** `GET /projects/$PROJECT/stats`. Zero memories means it was never indexed, not that your search is wrong. On Player One, use the `fold_indexing` tool's `index` action; for direct API work, see the `fold-api-runtime` skill.
5. **Wrong project.** Confirm the slug by listing. Easy to search the wrong one.

## Results are stale or missing recent changes

The indexed content lags the source. Use the `fold_indexing` tool's `index` action to process changes while skipping unchanged files. For direct remote-project sync and terminal job inspection, use the `fold-api-projects` skill. If a fresh job never reaches a terminal state and its logs stay silent, report the item and job id to the operator.

## "Indexing has stopped" (it usually hasn't)

Before reporting a stall, rule out the illusions:

1. **The job's `processed` count sits at 0** -- a job still cloning, pulling, or scanning hasn't reached its first batch; the counter only ticks once files start completing. Check `GET /status/jobs/$JOB_ID/logs` for movement.
2. **The project's file count isn't growing** -- during a format rebuild the indexer re-processes *existing* files (same paths), so distinct-file counters barely move at full throughput. Job progress and logs are the truth; the file counter only grows on genuinely new files.
3. **Progress is crawling, not frozen** -- Fold slows or waits when its language service is struggling. The job may be healthy even when progress is slow. Check the plain health status with the `fold_status` tool and use the `player-one-gateway-usage` skill to explain the wider service gauge.

A real stall is: live progress frozen AND job logs silent for many minutes. Then report it (the support copy-box below is what to hand over).

## Pausing or checking token usage

These are normal runtime controls, not troubleshooting. Use the `fold-api-runtime` skill, the `fold_status` tool and the `fold_indexing` tool.

A durable pause is the safe way to stop background indexing. It preserves queue position and completed work, combines incoming changes and can resume automatically at a chosen time. Do not cancel a job or detach a Fold source as a substitute for pausing. Cancellation is terminal job control; detaching removes the index and its search source.

Search and recall still work while background indexing is paused and may still spend tokens. The `player-one-gateway-usage` skill explains the live Background services gauge; the Fold page and the `fold_status` tool carry persisted per-item usage.

## When it's genuinely not your end

Embedding/LLM provider outages, a wedged job worker, a Qdrant dimension mismatch, a locked database -- these surface as 5xx or as jobs that never finish, and you can't fix them over the API. Don't thrash retries or reindex loops against a broken backend.

When you hit one of these, the right move is to **tell the operator to file an issue with support**, and hand them something they can paste straight in. Do **not** explain the diagnosis -- they don't need to understand Qdrant or job workers. Say, in one plain line, that their knowledge base has a problem you can't fix from here and that support needs to look. Then give them a copy box with the raw facts for support (not your analysis):

```
Fold issue report (for support)
--------------------------------
What I was doing: <plain one-liner, e.g. "searching the project knowledge base">
Failed call:      <METHOD /path>
Status / error:   <e.g. 500, or "job stuck">
Project:          <slug>
Job id:           <id, if there is one>
Logs (tail):      <last few log lines, if any>
Time:             <when it happened>
```

Fill the fields you have, leave blank the ones you don't. Keep the box to facts -- support reads the report, the operator just forwards it. Then stop; the fix is on the server side.

## Telling a user

Translate, don't dump. "I can't reach your knowledge base right now, it looks like the server's down" or "that project hasn't been indexed yet, I've started it and it'll be ready shortly", not the status code and the curl line. For anything that needs the server fixed, point them at support with the copy box above rather than walking them through the internals. For cost questions, lead with the plain version from the `player-one-gateway-usage` skill.
