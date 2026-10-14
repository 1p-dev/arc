---
name: security-web-api
parent: security-core
description: "Web & API surface field notes: the bypasses that defeat naive fixes — strict-dynamic CSP, signed double-submit, SSRF rebinding, BOLA/BFLA, ORM/NoSQL operator injection."
metadata: {"player-one": {"emoji": "🌐", "always": false}}
disable-model-invocation: true
---

# Web & API security

security-core owns the trust-boundary gate, ASVS-over-Top-10, and source→sink tracing. Don't repeat them. This is the surface-specific knowledge: where the obvious fix has a known bypass.

## Access control (where the real bugs live)
- **BOLA/IDOR is invisible to scanners** — it returns 200 with valid data. The check must be in *every function that loads a record from a client-supplied id*, not at the endpoint. Comparing session-user to a single id param is not enough; ownership is per-object, per-path. Random GUIDs are not a control — they slow enumeration, they don't authorize.
- **BFLA hides behind working functionality.** Testers find it by swapping the HTTP verb (GET works → try PUT/DELETE) and replaying admin routes pulled from JS bundles with a low-priv token. If it doesn't return 403, it's a finding. Automated tools miss it because every request authenticates fine.
- **Mass assignment is a privilege-escalation vector, not a hygiene nit** — binding request body straight to the model lets `isAdmin`/`role`/`account_type` ride in. Allowlist writable fields per role; never blocklist.

## Injection — parameterization has three blind spots
Parameterized queries bind *values*, not structure. ~30% of ORM apps still have SQLi via: (1) raw escape hatches (`$queryRawUnsafe`, `.raw()`, string-built HQL); (2) **identifiers** — table/column/`ORDER BY` names can't be parameterized, so map them through an allowlist derived from app metadata; (3) **NoSQL operator injection** — `{$gt:""}`/`$where` slipped into Mongo queries (live: CVE-2024-53900, bypassed by CVE-2025-23061 nesting `$where` under `$or`). Allowlist accepted keys; reject `$`-prefixed input.

## XSS / CSP — allowlist CSP is theater
URL-allowlist CSPs are bypassable in most real configs (JSONP / Angular gadgets on an allowed origin). The only CSP worth shipping: `script-src 'nonce-{random}' 'strict-dynamic'; object-src 'none'; base-uri 'none'`. `base-uri 'none'` is not optional — without it an injected `<base>` reroutes every relative script load. Roll out with `Content-Security-Policy-Report-Only` first. CSP is defense-in-depth — it caps blast radius, it does not fix the XSS; still encode at the sink.

## CSRF in the SameSite era — necessary, not sufficient
`SameSite=Lax` is default in Chrome/Edge but **not Firefox/Safari**, and it still ships the cookie on top-level GET navigations — so any state-changing GET is unprotected. SameSite is scoped to the registrable domain: a vulnerable sibling subdomain or a subdomain takeover is "same-site." Naive double-submit is bypassed by anyone who can write a cookie on the domain (sibling subdomain, HTTP cookie injection) — use the **signed (HMAC) double-submit** or a synchronizer token bound to the session. Stack tokens *with* SameSite, don't swap.

## SSRF — validate the IP at connect time, not the URL at submit time
Any defense that resolves a hostname, checks the IP, then hands the *hostname* back to the HTTP client is beaten by DNS rebinding (TTL flips to 169.254.169.254 between check and fetch). Resolve once, validate against an allowlist, and pin *that IP* for the connection. Layer it: egress-deny network posture + URL allowlist + enforce IMDSv2 on every workload that fetches outbound — IMDSv2's required PUT-token handshake means a GET-only SSRF can't reach AWS metadata even through a rebind.

Go deeper: OWASP API Security Top 10 (2023) editions site for BOLA/BFLA, and web.dev/articles/strict-csp for the nonce + strict-dynamic policy.
