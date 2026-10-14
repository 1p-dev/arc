---
name: dev-api
parent: dev-core
description: "The contract mechanics for REST/GraphQL — versioning that won't trap you, cursor pagination that won't lie, error shapes and rate-limit signals clients can act on."
metadata: {"player-one": {"emoji": "🔗", "always": false}}
disable-model-invocation: true
---

# API contracts — the mechanics that bite

dev-core owns SemVer, contract-first, and idempotency-as-principle. This is the API-specific reality those don't cover. The governing fact: **Hyrum's Law** — with enough clients, every observable becomes a contract. Sort order, null-vs-absent, field presence, error strings, cursor shape: someone depends on it whether you documented it or not. Design assuming that.

## Versioning — the trap is the second version, not the first

- **URL path versioning (`/v2/`) wins on operability**, not aesthetics. When a 3am log line says `/v2/charges`, you know exactly what ran. Accept-header / content-negotiation versioning is "RESTful" and has never worked cleanly at scale — it hides the version from logs, proxies, and CDNs. Header versioning costs you incident-response time. Take the ugly URL.
- **The real cost is the test/deploy matrix, not the code.** Every live version multiplies CI and on-call surface. Don't version the whole API for one changed endpoint — version at the smallest contract boundary you can.
- **Deprecation is a product problem, not a comms problem.** "Announce a sunset date" fails because teams extend it repeatedly when clients don't move. What works: ship the sunset date *at launch*, instrument per-client usage of the old version, and build migration tooling for your **top 3 actual integration patterns** (not a generic guide). You can't retire what you can't measure.
- Adding email-format validation to a field that took any string **is a breaking change** — existing valid-to-them payloads now 422. Tightening input is breaking; loosening output is breaking. When unsure, it's breaking.

## GraphQL — evolve, don't version; nullability is the landmine

- GraphQL's whole bet is additive evolution + `@deprecated` over versions. That only holds if you **start fields nullable**. Non-null is a one-way door: you can widen null→non-null safely, never non-null→null.
- **Non-null error propagation is the production killer.** A resolver error on a non-null field bubbles to the nearest nullable parent; if the chain is non-null to the root, the *entire response* `data` goes null. One bad row in a `[Author!]!` list nulls the whole list. Reserve non-null for things that are truly never-null *and* whose failure should take the parent down with them. Errors go in the top-level `errors[]` array — partial data + errors is the feature, don't defeat it.
- CI schema-diff tools call non-null→null "compatible." It isn't. They miss the runtime break.

## Pagination — offset lies under concurrent writes

- **Offset/page-number pagination is incorrect, not just slow.** Delete a row on page 1 and the row that was first on page 2 silently shifts into page 1 — the client paging forward never sees it. And `OFFSET 20000` scans and discards 20k rows every time; cost is linear in depth.
- **Keyset/cursor: `WHERE (sort, id) > (:last_sort, :last_id)` — an index seek, constant cost at any depth.** The cursor tuple **must end in a unique column** (usually the PK) or identical sort values lose rows at page boundaries.
- **Make the cursor opaque** (base64 the tuple). If clients can read it, they parse it, and per Hyrum it's frozen. But base64-encoding an *offset* is offset pagination with extra steps — encode the actual keyset values.
- **Don't return total count.** `COUNT(*)` with filters is expensive on big tables and stale the instant you send it. To answer "is there a next page," fetch `limit + 1`, return `limit`, and report `has_more` from the spare row.
- Postgres gotcha: sequences and `now()` commit out of order, so the newest rows at the tail aren't reliably ordered by id/timestamp — keyset can skip a just-committed row. Acceptable for feeds; not for "process every row exactly once."

## Error shapes — a stable code, never prose

- Status code alone is too coarse (which kind of 400?) and the message string is for humans. Return a **stable machine-readable `code`** (`PAYMENT_INSUFFICIENT_FUNDS`) plus human `message`, a `request_id` for support correlation, and a `details` object. Clients branch on `code`; never make them parse the message — that string *will* get reworded.
- **RFC 9457 (Problem Details, `application/problem+json`)** is the standard shape — adopt it so you don't reinvent the envelope. Two gotchas: the `type` URI is itself a contract (switching a placeholder to a resolvable URL is a breaking change), and over-detailed errors leak internals — scrub stack traces and SQL.

## Rate limits — tell the client what to do next

- A bare `429` is useless. Return **`Retry-After`** so the client knows the wait. The IETF `RateLimit`/`RateLimit-Policy` draft headers advertise remaining quota and window so well-behaved clients self-throttle *before* hitting the wall. If both are present, `Retry-After` takes precedence.
- **Idempotency-Key mechanics (the part dev-core's "be idempotent" doesn't spell out):** persist the key with a state machine. Reuse with **different params → `409`** (client bug, don't silently serve the old result). Concurrent retry while the first is still in flight → `409` via a lock with timeout, not a duplicate execution. Store keys ~24–72h. Commit recovery checkpoints in the same transaction as each phase's work so a retry resumes mid-flow instead of re-charging.

Go deeper: brandur.org/idempotency-keys (the canonical recovery-point/atomic-phase design) · RFC 9457 + the IETF httpapi RateLimit-headers draft for the wire formats.
