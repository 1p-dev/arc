---
name: dev-security
parent: dev-core
description: "Non-obvious traps in authz, crypto, secrets, and vuln triage — the failures that survive code review."
metadata: {"player-one": {"emoji": "🔒", "always": false}}
disable-model-invocation: true
---

# Security-sensitive code

dev-core covers input validation, least privilege, and not rolling your own crypto. This is the layer beneath that — where careful-looking code is still wrong.

## Authorization (the #1 real-world breach class)

Authn answers "who are you"; authz answers "can THIS principal touch THIS object." The bugs live in the second. A request returning syntactically valid data is the *normal* case for a broken-object-level-auth (BOLA/IDOR) bug — nothing throws, so tests and scanners pass. The check has to be **per-object, not per-route**: `WHERE id = :id AND owner_id = :current_user` in the query itself, never a route guard that trusts the path param.

- Scope every data access by the authenticated tenant/owner at the data layer, not in a middleware layer that a later endpoint forgets to call. "Spaghetti security" — some handlers guarded, one isn't — is the dominant failure mode.
- The dangerous verbs are the ones nobody writes negative tests for: bulk endpoints, `PATCH`/`PUT` with attacker-chosen fields (mass assignment of `role`, `owner_id`, `is_admin` — allowlist input fields, never bind request bodies straight to models), GraphQL nested resolvers, and webhook/callback routes.
- For every "user can read/write X" rule, the load-bearing test is the **cross-tenant negative**: user A gets 403/404 on user B's object. Absence of that test ≈ absence of the control.

## Crypto (correct primitive, fatal parameters)

The library choice is usually fine; the parameters are where it breaks.

- **AES-GCM is a footgun on nonces.** Its 96-bit nonce is too small for random generation at volume — random nonces stay safe only to ~2^32 messages per key. Prefer **XChaCha20-Poly1305** (192-bit nonce, random nonces safe indefinitely). If stuck with GCM, use a counter nonce and rotate keys; never reuse a (key, nonce) pair — one reuse leaks the auth key and breaks all messages under it.
- Never ship unauthenticated CBC/CTR/raw-ChaCha — it enables tampering and padding-oracle attacks. Always an AEAD.
- Compare MACs/tokens in **constant time** (`hmac.compare_digest` / `crypto.timingSafeEqual`), never `==`.
- Passwords: **Argon2id, ≥64 MiB / ≥3 iterations / parallelism ≥1**. bcrypt is fine (cost ≥12) but truncates at 72 bytes. PBKDF2 only as last resort, ≥600k iterations. SHA-256(password) is not hashing.
- `Hash(secret || msg)` is forgeable via length-extension on SHA-256/SHA-1/MD5 — use HMAC. When MAC-ing concatenated variable-length fields, include field lengths or an attacker shifts bytes across the boundary.

## Secrets

A leaked secret is compromised the instant it's committed — **rotation, not history-scrubbing, is the fix**. `git filter-repo`/BFG only address compliance; if you didn't rotate, you didn't remediate. (64% of secrets leaked years ago are still live.) Surface the rotation step explicitly; don't just delete the line. Secret-scanners disagree (18-76% true-positive overlap) — a clean scan is not proof. AI-authored commits leak secrets at ~2x the human baseline, so audit your own diffs harder.

## Vulnerability triage

CVSS severity alone predicts ~2% of real exploitation while flagging ~57% of findings — it is noise as a sole gate. Prioritize by **KEV (in CISA's actively-exploited list → drop everything) → EPSS (exploit probability) → reachability** (does our code actually call the vulnerable path?). A CVSS 9.8 in an unreachable transitive dep outranks nothing. For AI-suggested dependencies be paranoid: ~1 in 5 meet basic safety bars, ~20% of recommended package names don't exist (slopsquatting bait) — verify the package exists, is the real maintainer, and predates the suggestion before adding it.

Go deeper: OWASP Authorization & Cryptographic Storage Cheat Sheets (cheatsheetseries.owasp.org); samuel-lucas6/Cryptography-Guidelines (GitHub) for nonce/key thresholds.
