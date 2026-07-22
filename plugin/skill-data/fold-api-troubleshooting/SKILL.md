---
name: fold-api-troubleshooting
parent: fold-api
description: "Diagnose Fold API problems: instance reachable?, decode HTTP status codes, work out why a search came back empty or wrong, and how to pause or throttle Fold when a user is worried about token usage or cost. Use when a Fold call fails or behaves oddly, or when someone wants to stop/slow Fold's LLM spend. Trigger on 'fold api not working', 'fold returning nothing', 'fold 401', 'fold 404 project', 'fold search empty', 'fold connection refused', 'fold giving stale results', 'pause fold', 'fold using too many tokens', 'stop fold indexing'."
metadata:
  openclaw:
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

No auth needed. If this fails to connect, the problem is the URL or the server being down, not your token or query. Check `$FOLD_URL` (right host, right port, default `8765`, `http` vs `https`). Immediately after an Easy or Fold restart, retry health with short backoff for up to about two minutes before declaring it unavailable. Everything below assumes `/health` answers.

## Decode the status code

| Code | Means | Do |
|---|---|---|
| Connection refused / timeout | Server down or wrong URL | Fix `$FOLD_URL`; ask the operator if the instance is running |
| 400 | Bad request body | Usually an empty `query`/`task`, or sending two of `offset`/`head`/`tail` together (they're mutually exclusive). Fix the body |
| 401 | Token missing / invalid / expired / revoked | Re-check the header; verify with `GET /auth/me`; get a fresh token. See `fold-api-auth` |
| 403 | Token valid, no access to **this project** (or not admin for an admin route) | An access problem, not a token problem. Operator must grant membership, or target a project you can see |
| 404 | Unknown project slug/UUID, or unknown file path | List projects to get the real slug; check the path is relative to project root and the file is indexed |
| 413 / "file too large" | File over 10 MB, or you asked for >5000 lines | Slice with `offset`+`limit` / `head` / `tail` |
| 5xx | Server-side failure (often a provider error mid-request) | Retry once; if it persists it's the operator's problem, e.g. embedding/LLM provider down |

## Search came back empty

Work down this list, cheapest first:

1. **Score too high.** Default `min_score` is 0.4. Drop to 0.25 and retry. This fixes most "nothing found".
2. **Query too terse.** "validateToken" matches summaries poorly. Rephrase as what the code *does*: "function that validates auth tokens". See `fold-api-search`.
3. **Filtering yourself out.** A tight `source` or date range can empty the results. Remove filters and retry. Remember `tags`/`author` on search are ignored, so they're not the cause, but `source` and dates do bite.
4. **Project is empty.** `GET /projects/$PROJECT/stats`. Zero memories means it was never indexed, not that your search is wrong. Trigger indexing (`fold-api-projects`).
5. **Wrong project.** Confirm the slug by listing. Easy to search the wrong one.

## Results are stale or missing recent changes

The content indexed lags the source. The index refreshes via webhook, file watcher, or an explicit job. Trigger a `sync` (recent changes) or `reindex` (everything) and watch the job, per `fold-api-projects`. If a freshly-triggered job never reaches a terminal state and its logs are silent, that's a server-side stall: report it to the operator with the job id, you can't fix the worker from the client.

## "Indexing has stopped" (it usually hasn't)

Before reporting a stall, rule out the illusions:

1. **The job's `processed` count sits at 0** -- a job still cloning, pulling, or scanning hasn't reached its first batch; the counter only ticks once files start completing. Check `GET /status/jobs/$JOB_ID/logs` for movement.
2. **The project's file count isn't growing** -- during a format rebuild the indexer re-processes *existing* files (same paths), so distinct-file counters barely move at full throughput. Job progress and logs are the truth; the file counter only grows on genuinely new files.
3. **Progress is crawling, not frozen** -- Fold deliberately protects itself when the LLM provider struggles, and that reads like a stall. Per-call retries absorb transient 5xx/429s; a **slowdown mode** kicks in after a burst of failures (a short pause, then roughly half speed for a few minutes); and a **wait-for-recovery** hold parks files in a queue, rather than failing them, while the provider is fully unavailable. The job is healthy -- the provider is the bottleneck. The spend pauses with it, so there's nothing to cancel; check the provider's health (`easy-gateway-usage`) rather than the job.

A real stall is: live progress frozen AND job logs silent for many minutes. Then report it (the support copy-box below is what to hand over).

## Pausing or throttling Fold (token usage / cost)

Fold spends LLM tokens: every chunk it indexes gets an LLM-written summary plus an embedding, and the AI-ready `context` bundle summarises hits on the fly. On Easy this shows up on the top-bar **gateway clients** plug icon as the `fold` client, and lands on your provider chips as real cost. If a user asks "why is Fold using tokens" or "can we pause it", that's expected behaviour, not a fault -- explain it from `easy-gateway-usage`, then offer the levers below in increasing order of severity:

1. **Just wait.** The spend is front-loaded: a big burst while a project first indexes (or after a reindex), then near-silent. The plug pulses during indexing and settles. Don't reindex needlessly -- a full `reindex` re-embeds *everything* and is the most expensive thing you can trigger. Prefer `sync` for incremental updates.
2. **Stop a runaway job.** If indexing is churning right now, cancel the job: `POST $FOLD_URL/status/jobs/$JOB_ID/cancel` (find it via `GET /projects/$PROJECT/jobs`). This halts the in-flight spend without tearing anything down.
3. **Narrow what's indexed.** If a project is indexing far more than it needs, tighten its `include`/`exclude` patterns so fewer files are chunked and summarised. (Note: changing patterns queues a reindex, so it costs once to save later.)
4. **Detach Fold from a workspace.** To stop a specific agent-workspace's project from being maintained at all, detach it -- this removes it as a `context_search` source too. Destructive (deletes the index); confirm with the operator first. The full detach sequence (and the DB write-back it needs) is in `fold-tools`.
5. **It's the provider that bills, not Fold.** Reducing Fold spend is really about reducing LLM calls. If the concern is the overall bill, the provider usage chips and the Usage page are the accounting view; `easy-gateway-usage` explains the plug-vs-provider distinction for the user.

Never detach or reindex to "save tokens" on your own initiative -- both have side effects (lost index, or a fresh expensive pass). Surface the trade-off and let the operator choose.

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

Translate, don't dump. "I can't reach your knowledge base right now, it looks like the server's down" or "that project hasn't been indexed yet, I've started it and it'll be ready shortly", not the status code and the curl line. For anything that needs the server fixed, point them at support with the copy box above rather than walking them through the internals. For cost questions, lead with the plain version from `easy-gateway-usage`.
