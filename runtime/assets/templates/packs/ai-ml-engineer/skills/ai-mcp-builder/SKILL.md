---
name: ai-mcp-builder
parent: ai-core
description: "Building MCP servers/tools that real agents use correctly: consolidation, token-budgeted responses, descriptions that survive eval transcripts."
metadata: {"player-one": {"emoji": "🔌", "always": false}}
disable-model-invocation: true
---

# MCP server & tool design

A passing unit test means nothing here. The failure mode is the agent picking the wrong tool, padding a param, or drowning in your response — none of which a unit test catches. Build the eval harness *first*, from transcripts.

## Consolidate, don't mirror the API
One MCP tool ≠ one REST endpoint. Wrapping an API 1:1 forces the agent to orchestrate multi-step workflows in its own context — the prime source of hallucinated tool sequences. Collapse `list_users`+`list_events`+`create_event` into `schedule_event`; do the multiple API calls inside the tool. Fewer tools = fewer descriptions in context = lower error rate. At scale, raw tool definitions cost *hundreds of thousands of tokens* before the agent reads the request — the documented Drive→Salesforce code-execution path dropped 150k→2k tokens (98.7%). If you have hundreds of tools, expose them as on-demand code/files (progressive disclosure) rather than all upfront.

## Responses are a token budget, not a payload
Every tool result transits context, twice if it gets copied into a downstream call. Concrete moves that move the needle:
- **Paginate by token budget, not record count.** Log/row sizes vary 100B–1MB; cut the response at N tokens and return a cursor. Record-count limits are broken for heterogeneous data.
- **Format matters more than expected:** CSV ~½ the tokens of JSON for tabular; YAML ~20% less for nested. Datadog fit ~5x more records per token this way.
- **Expose a `response_format: concise|detailed` enum** (GraphQL-style). Concise drops `uuid`, `mime_type`, `256px_url`; but keep the IDs needed to chain calls (`thread_ts`, `channel_id`) or the agent re-fetches. Claude Code truncates tool output at 25k tokens by default — design under it.
- **Resolve UUIDs to semantic names** in output; arbitrary alphanumerics measurably raise retrieval hallucination.
- Give the agent a query language (SQL/filter DSL) over raw dumps — agents answering analytical questions from samples burn tokens; Datadog saw ~40% cheaper runs letting agents `SELECT`/`COUNT`/`LIMIT`.

## Descriptions: the design surface where bugs live
97% of real-world tools carry a description "smell." The ones that actually hurt: **unclear purpose** (when to call, not just what it does), **opaque params** (name them explicitly, state formats — `start`/`end` with no `yyyy-mm-dd` makes agents default to giant date ranges), **unstated limitations/failure modes**. Front-load the critical sentence; agents skim long descriptions. Counter-finding: *usage examples don't reliably help* and full augmentation can cost +67% steps — prefer short, targeted descriptions over kitchen-sink ones.

## Errors and results steer the next action
Tool results aren't REST responses — they can carry reasoning. `unknown field 'stauts' – did you mean 'status'?` or `searched 'payment', did you mean 'payments'?` gives a clear next step; a bare `invalid query` makes the agent retry *identically*. Add a `search_docs`/syntax-lookup tool so the agent fetches detail on demand instead of you cramming everything into descriptions.

## Test with real agents, on realistic tasks
Weak eval: "search logs for `purchase_complete`." Real eval: "find the triple-charge issue and whether other customers were hit" — forces dozens of chained calls against realistic data, not a sandbox. Read the transcripts: this is how you catch behavioral drift (Claude was found silently appending `2025` to a search `query`; the fix was the *description*, not the code). Keep a held-out task split — eval-driven description tuning overfits, and the gains look real until the held-out set says otherwise. Namespacing matters (prefix vs suffix has non-trivial, model-dependent eval effects) — pick it by measuring, not taste.

Go deeper: Anthropic, ["Writing effective tools for AI agents"](https://www.anthropic.com/engineering/writing-tools-for-agents) and Datadog, ["Designing MCP tools for agents"](https://www.datadoghq.com/blog/engineering/mcp-server-agent-tools/).
