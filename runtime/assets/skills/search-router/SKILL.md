---
name: search-router
description: "Advanced routing and tuning for `context_search`: deliberate query angles, filters, source-access changes, result-score interpretation and backend-capacity diagnosis. Load when a normal search needs adjustment or explanation; routine discovery is already covered by `nano-loop` and the tool result."
metadata:
  openclaw:
    emoji: "🔍"
    always: false
disable-model-invocation: true
---

# Search router

`context_search` is the default discovery tool. `nano-loop`, the tool schema and the result itself cover routine use. Use this router when a search needs deliberate tuning, its results need interpretation, or its available sources need changing.

## Tune one call

- **A genuinely different angle:** add `query2`. Use a different route to evidence, such as concrete task plus capability, literal term plus symptom, or implementation plus concept. A paraphrase only divides the result budget.
- **Exact terms:** add `keywords`. This drives the keyword backends while `query` continues to drive semantic search. With `keywords` alone, semantic sources are skipped.
- **A real time window:** use `after` and/or `before` with ISO dates. Words such as 'recent' and 'latest' are semantic terms, not date constraints.
- **A document class:** use `types` to narrow the full-text layer. The tool schema lists the current values.
- **Known semantic sources:** use `sources` to narrow the available Fold-backed set. It never widens access.
- **Provider noise or a specialist search:** use `providers` to cap or skip individual providers. The tool schema is the authority for current provider names and defaults.
- **Output size or deadline:** use `limit` or `timeout`. A timeout overrides provider deadlines; Fold and full-text deadlines start after backend admission.

## Interpret the result

- Results are grouped by provider. Each row carries the path or identifier for the next read or tool call.
- Skill matches are candidates. Load one only when its full description adds guidance specific to the task.
- Compare scores only within the same provider. Hits below roughly 0.35 times that provider's top score are usually noise; tightly bunched scores need verification from the source.
- Fold keeps similarly scored hits together and groups additional matching spans from the same file. Read the returned span directly instead of searching the file again.

## Backend pressure

Use one `context_search` call per turn where possible. `query2` is the fast path for a second angle because Fold and full-text searches share process-wide admission gates.

- `timed out (Nms)` means the admitted backend exceeded its own deadline. Repeating the same query rarely helps.
- `skipped (search backend at capacity)` means the backend shed the request before it started. Use the partial results or narrow the next call.
- `SOURCES TRIMMED` means more semantic sources were available than one call can search. Pin a smaller `sources` list or fix the project's context connections.

## Route deeper work

| Need | Load |
|---|---|
| Full `context_search` reference and result shape | `easy-context-search` |
| Inspect or change Project, Memory Space, Workspace or standalone Fold source access | `context-sources` |
| Direct Fold administration or known-project operations | `fold-api` |
| Full-text index health and indexing behaviour | `search-index` |
| Invoke a flow found in search | `flowdown-invoke` |
