---
name: backend-security
parent: backend-core
description: "Backend security where it actually breaks — object-level authz, token confusion, secret lifetime, parse-don't-sanitize, and the 2025 OWASP reshuffle."
metadata: {"player-one": {"emoji": "🔒", "always": false}}
disable-model-invocation: true
---

# Security — the non-obvious failure modes

Generic advice (validate input, parameterise queries, hash passwords, don't commit secrets) is assumed. This is the part that's actually wrong in real systems.

## Authorization is the #1 risk and the hardest to test

Broken Access Control has topped the OWASP list since 2021 and stays #1 in 2025; BOLA (object-level authz) is the most-exploited API class and drove most API-related Known Exploited Vulns in 2025. Why it persists: a valid session is treated as proof that every referenced object is fair game. Scanners and WAFs can't catch it — they don't know which user owns which row. So:

- Authorize the **object**, not the route. `GET /orders/{id}` with a logged-in user is useless unless you check that *this* user owns *that* order, server-side, on every request — including reads, list endpoints, and nested/expanded fields. Sequential or guessable ids make IDOR trivial; UUIDs reduce discovery but are **not** an access control.
- The killer is *inconsistency*: 12 endpoints check ownership, the 13th doesn't. Centralize the decision (a policy layer / middleware that takes subject+object+action) so a new endpoint is default-deny and can't silently skip the check. Scattered inline `if` checks are how the 13th endpoint happens.
- For non-trivial models, relationships *are* the policy — reach for ReBAC / a Zanzibar-style or policy-engine (OPA/Cedar) authz service rather than re-deriving "can edit" in each handler. SSRF folded into Broken Access Control in 2025: validate outbound request targets against an allowlist too.

## Tokens: the bypasses that still work in 2026

- **Algorithm confusion / `alg:none`.** Reject `alg:none` explicitly and pin an exact algorithm allowlist — don't trust the library's default. RS256→HS256 confusion lets an attacker sign with your *public* key as the HMAC secret if verification shares a code path; never feed an attacker-controlled `alg` or `kid` into key selection. Validate `kid` against a strict allowlist.
- A JWT you can't revoke is a window, not a credential. Keep access tokens short (minutes) and put revocation/rotation on the refresh token or a session record. Always verify `exp`, `aud`, and `iss` — a missing audience check = a token minted for service A replays against service B.

## Secrets: lifetime beats vaulting

The real metric is credential *lifetime*, not where it's stored. 64% of credentials leaked in 2022 were still valid in 2026 — rotation is a governance failure, not a tech gap, and machine identities outnumber humans ~80:1. Prefer **short-lived, brokered credentials** (OIDC workload-identity federation: CI/runtime presents an attestation, gets a minutes-TTL token) so there is no static secret to leak or rotate. Fall back to a vault only for credentials that genuinely can't be federated (legacy DBs, third-party APIs) — and then scope + auto-rotate them. A long-lived API key pasted into an env var is the default everyone reaches for and the thing to design out.

## Validate by parsing, encode by destination

Validation (reject non-conforming input at the boundary, allow-list) and output encoding are *different jobs* — neither replaces the other. The non-obvious parts:

- Don't sanitize by stripping bad patterns; **parse into a typed value** and reject what won't parse. Regex denylists lose to Unicode normalization, alternate encodings, and parser-differential bugs (your URL/JSON/XML parser disagreeing with the next service's → SSRF/RFI).
- Encode at the **sink**, for the sink's context (HTML vs SQL vs shell vs JSON), not once at input. The same value is dangerous in one context and inert in another.

## What the 2025 OWASP reshuffle is telling you

- **Security Misconfiguration jumped #5→#2.** Continuous deploy without continuous config-scanning opens live exposure windows; behavior now lives in config, so config is attack surface.
- **Software Supply Chain Failures is new at #3** — highest exploit/impact scores but near-zero scanner coverage (think Log4Shell, dependency-confusion, poisoned build steps). Pin and verify dependencies and build provenance; the app you wrote isn't the only thing shipping.
- **Mishandling of Exceptional Conditions is new at #10:** failing *open* on error, leaking internals in stack traces, logic that mis-handles the abnormal path. The expensive vulns are designed in, not typo'd in — threat-model the new surface before it ships.

Go deeper: OWASP API Security Top 10 (BOLA / API1) and the OWASP ASVS V1 Encoding & Sanitization chapter for the parse-not-strip stance; PortSwigger Web Security Academy's JWT labs for the algorithm-confusion attack hands-on.
