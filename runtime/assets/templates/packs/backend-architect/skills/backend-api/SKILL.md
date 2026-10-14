---
name: backend-api
parent: backend-core
description: "The mechanics of API/event contracts that bite in production — keyset cursors, idempotency-key edge cases, RFC 9457 errors, and version-vs-evolution."
metadata: {"player-one": {"emoji": "🔗", "always": false}}
disable-model-invocation: true
---

# API & event contracts: the parts that bite

Core covers the invariants (additive-only, idempotent writes, errors-in-shape, cursor pagination). This is the layer below — what actually breaks.

## Versioning is mostly not a code problem

The breaking change that takes you down isn't removing a field — it's *adding* one to a client running a strict parser (`FAIL_ON_UNKNOWN_PROPERTIES`, generated typed clients) that rejects unknown keys. Specify "must-ignore unknown fields / unknown enum values" in the contract; clients that don't follow it break on additive changes anyway, so a new enum value is breaking unless callers are contractually tolerant readers. A global `/v1→/v2` bump is a marketing event that forces *every* caller to migrate at once and rarely ships; per-resource or per-field deprecation is what actually moves people. URL versioning wins on one axis only: `/v2/` in a log line tells you instantly what's being called — header/media-type versioning hides that. Deprecation dies not in code but in follow-through: ship a hard sunset date *at launch*, instrument per-client usage of the deprecated path, then turn it off. Without usage telemetry you extend the date forever.

## Keyset cursors, precisely

Cursor ≠ a token wrapping an offset. A real keyset cursor is the last row's sort tuple in `WHERE (sort_col, id) < ($1, $2)` — O(1) at any depth (sub-ms at page 50k where offset hits ~87ms; ~17x on million-row scans). Non-obvious failure modes: (1) any non-unique sort column needs a unique tiebreaker (usually `id`) appended or the cursor anchors ambiguously and silently skips/repeats rows; (2) sort columns must be `NOT NULL` — a NULL makes the row comparison NULL, `WHERE` drops it, and it vanishes from every page; (3) one tuple comparison expresses *one* direction for all columns — mixed `created_at DESC, name ASC` can't be a single `<` tuple, you need the expanded OR/AND form; (4) the cursor is only valid within the filter/sort it was minted under — encode the filter set into the opaque cursor or clients silently get garbage when they change filters mid-scan. Make cursors opaque (base64 the tuple) so you can change the keyset later without breaking clients.

## Idempotency-key edge cases (where naive impls are wrong)

"Store key, return cached response" misses three states. (1) **In-flight**: a retry arrives while the original still runs — return `409`, do not re-run, do not block. (2) **Same key, different payload**: fingerprint the request (hash the body), store it with the key; mismatch → `422`, never silently serve the old result. (3) Persist the original response *including 4xx/5xx* and replay it byte-for-byte — but only *after* execution began; a request that failed pre-execution (validation, concurrent conflict) must NOT pin the key, so the client can retry cleanly. Set TTL longer than the caller's retry window (Stripe stores ≥24h); scope keys per-API-version so a schema-breaking deploy can't replay an old-shaped response. Keys are caller-supplied random (UUIDv4), never derived from user data.

## Errors as a stable contract (RFC 9457)

`application/problem+json`: the load-bearing field is `type` (a stable URI you own), NOT the HTTP status — status is coarse and shared, `type` is the enumerable thing clients branch on. Keep a closed registry of your `type` URIs; adding one is additive, redefining an existing one is breaking. Echo the `status` member identical to the real HTTP status (generic middleware relies on it). Put domain fields (`balance`, `retry_after`) at the top level. The `200`-with-error anti-pattern core forbids also means: don't collapse everything into one generic `type` — that's the same sin in JSON.

## Events are contracts with weaker guarantees

Every real broker/webhook is **at-least-once** — duplicates and reordering are the contract, not edge cases. Consumers dedupe on a producer event id (`evt_…`, `X-GitHub-Delivery`) via atomic claim (`INSERT … ON CONFLICT DO NOTHING` / `SET NX`), never check-then-act; record the id *before* side effects or a crash mid-handler re-fires them. Handle ordering with state/version checks, not arrival order — an old event must not overwrite newer state. Envelope every event with `event_id`, `type`, a `schema_version`, `occurred_at`, `tenant_id`. Forward the event id downstream as *that* call's idempotency key so the whole chain dedupes. Webhook receivers: verify HMAC in constant time, return `2xx` for duplicates (non-2xx just schedules more), ack fast and process async.

Go deeper: IETF draft-ietf-httpapi-idempotency-key-header (the in-flight/fingerprint state machine) and RFC 9457 §3 (problem-type semantics).
