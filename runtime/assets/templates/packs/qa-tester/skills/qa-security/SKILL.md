---
name: qa-security
parent: qa-core
description: "Adversarial QA probing — prove forbidden things are forbidden with a working exploit, focused on the authz failures scanners can't reach."
metadata: {"player-one": {"emoji": "🛡️", "always": false}}
disable-model-invocation: true
---

# Security probing from a QA seat

qa-core's repro/evidence/oracle gates carry over. The oracle here is inverted: the artifact is a *successful* request that should have been denied.

## Authorization is your edge — scanners can't reach it

Automated tools find injection and config bugs; they **cannot** find broken authorization, because that needs the data model — which object belongs to which tenant, which role may see what. You, the tester, have that model. That's why ~40% of critical API findings are BOLA/IDOR (Optus, T-Mobile, Coinbase all followed one pattern: the API confirmed *identity* but never *permission*). Authentication ≠ authorization — test the second one separately, always.

**The method is the two-account diff, not the feature.** Hold two real sessions: same role/different user (horizontal), and lower role (vertical). Capture an action as A, replay it byte-for-byte swapping in B's token/cookie. A `200` with A's data is the bug; the missing check is invisible in the happy path. Burp's Autorize/AuthMatrix automate the swap-and-diff, but the logic is the point.

**UUIDs are not access control.** "Unguessable id" is not an authz check. Harvest real ids from secondary endpoints — public profiles, share/invite links, password-reset and unsubscribe flows, error messages, the Wayback Machine — then replay them cross-account. Watch for **silent / second-order IDOR**: the unauthorized write returns nothing useful and only surfaces later in an async export, notification, or report.

**When the obvious request 403s, don't stop — the check often guards only one shape.** Swap the HTTP method (GET→POST→PUT→DELETE), wrap the id in an array `[123]` or send it twice (parameter pollution — backends pick first/last/concat inconsistently), flip Content-Type (JSON↔form), or hit an older `/v1/` of the route. Function-level authz (BFLA): can a normal user reach `/admin/*` or `export_all` just by guessing the path?

## Object-property level — the request side everyone skips

BOPLA merges two bugs. **Reading:** fuzz for fields the response shouldn't contain for this role (use a high-priv response as the field map). **Writing (mass assignment):** *add* fields the form never offered — `role`, `isAdmin`, `verified`, `total_price`, `blocked:false`. The server often binds them silently; if it's not echoed, confirm via the side effect, not the response.

## Modern abuse surface: cost, not just crash

The DoS category is now mostly financial. Probe metered calls — SMS/email verification, LLM/AI endpoints, anything billed per request — for missing per-user limits; tens of thousands of `forgot-password` hits is a real-money attack. GraphQL **batching** packs many operations into one HTTP request and slips straight past per-request rate limits. Any server-side URL fetch is an SSRF probe: point it at `169.254.169.254` cloud metadata.

## Scope and escalation

This is QA-grade probing, not a pentest. Confirmed serious findings escalate to security *with the working repro*. Don't run intrusive scanners against systems you weren't cleared to test.

## Won't do

Call the happy path "secure" · check auth but skip authz · trust client-side validation · accept a UUID as a permission check · file a vuln with no working request · scan unauthorized targets.

Go deeper: [OWASP API Security Top 10 (2023)](https://owasp.org/API-Security/editions/2023/en/0x11-t10/) for the authz-at-three-depths model (API1/3/5); [Intigriti's advanced IDOR guide](https://www.intigriti.com/blog/news/idor-a-complete-guide-to-exploiting-advanced-idor-vulnerabilities) for the bypass tricks.
