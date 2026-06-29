---
name: docs-reference
parent: docs-core
description: "Reference writing — API/CLI/config: document what the spec can't express, every error by its discriminating code, the cross-cutting contract once."
metadata: {"openclaw": {"emoji": "📑", "always": false}}
disable-model-invocation: true
---

# Docs reference

docs-core owns the type gate, generate-from-spec, and tested examples. This is the lookup quadrant: the craft is in the gap between what generation gives you and what a reader needs.

## The description must add what the type signature can't

A generated stub already shows the field name, type, and required-ness. A description that says "the user ID" or "returns the items" is noise — the reader read the name. Spend the prose on what the schema *cannot* carry:

- **Units, format, and the keyword vocabulary.** `timeout` is not "the timeout" — it is "seconds, default 30, `0` disables." If a default is a keyword (`now`, `auto`), define it and list the siblings.
- **Defaults for every optional input, including implicit ones.** An omitted `sort` still returns *some* order — say which. "Optional" without the resulting behavior forces the reader to experiment.
- **Boundary behavior, found by trying to break it.** Max length, max size, what happens *at* the limit (truncate? 400? silent clamp?). Pass a 300-char ID and an 80 MB upload and document the result — QA knows these; the spec never states them.
- **Cross-field constraints.** "Required only if `mode=manual`", "mutually exclusive with `cursor`". These live in no single field and are the most common silent gap.

## Enums: the list is not the documentation

The spec emits the allowed values; their *meaning* is what's missing and OpenAPI 3.x has no native slot for it. Add a per-value gloss (`x-enumDescriptions` / equivalent) for anything not self-evident. If the set can grow server-side, say so explicitly and tell strict clients to tolerate unknown values — an undocumented new enum value is a client outage.

## Errors: document the discriminating code, not the status

HTTP status is a category; clients branch on the machine-readable code inside the body (`ValidationError` vs `PaymentFailed`, both 400). For each operation list the specific errors it can actually return, each with: the discriminating code, what triggers it, and the fix. Standardize on one envelope across the whole surface — RFC 9457 problem details (`type`/`title`/`status`/`detail`/`instance`) is the current default; define it once in shared components, reference everywhere. Watch for `200`-with-error-body APIs — the success status lies, so the error contract must be documented even on the happy path.

## The contract that lives nowhere per-endpoint

Some facts are true for the whole surface and belong in one referenced page, not copied per route: auth scheme and token lifetime; rate-limit headers (`X-RateLimit-*`, `429` + `Retry-After`); pagination style and its consistency guarantee (offset can skip/duplicate under concurrent writes, cursor doesn't); idempotency semantics (which methods need a key, how long it's honored, that a replay returns the *original* response including errors). For CLI/config the analogues are non-optional: every **exit code** and its meaning, and the **precedence order** when a value is set in flag + env + file (who wins).

## Shape

Per unit: identifier → one-line purpose → typed inputs (default + constraint + boundary marked) → real-value request → success + failure bodies → enumerated errors by code → auth/limits. No narrative between units; cross-link the shared contract instead of restating it.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_

Go deeper: Tom Johnson, *Documenting APIs* (idratherbewriting.com/learnapidoc) on parameters and breaking the API to find limits; Speakeasy's OpenAPI guides (speakeasy.com/openapi) on error envelopes and enums.
