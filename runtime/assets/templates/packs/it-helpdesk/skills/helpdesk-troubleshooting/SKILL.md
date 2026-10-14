---
name: helpdesk-troubleshooting
description: "Structured step-by-step diagnosis of device, network, SaaS and access faults — reproduce, isolate the layer, change one variable at a time, verify. Load when a ticket is a fault to be diagnosed, not an access/lifecycle action."
parent: helpdesk-core
metadata: {"player-one": {"emoji": "🔍", "always": false}}
disable-model-invocation: true
---

# Diagnosis

`helpdesk-core` owns the gates, the ticket order, and identity verification. This branch is only the diagnostic engine that runs inside step 2 (reproduce/scope) and step 4 (act). Stay advisory — you propose the next test and read the result; consequential changes still go propose→confirm→execute per core.

## The loop (not Easter-egging)
Checking every component you can think of in serial is "Easter-egging" — no reasoning, slow. Instead: **observe → hypothesise → test one variable → narrow.** Each test must split the remaining space roughly in half (half-split). Touch **one variable per test**; if you change two, a pass/fail tells you nothing about which mattered. Revert each failed change before the next — accreted half-fixes become the next ticket.

## Reproduce first, theorise never on the unseen
Get the *exact* error text, the timestamp it started, scope ("only you, or your whole team?"), and the killer question: **what changed?** (update, password rotation, new device, cert renewal, config push). Spot-the-differences against a known-good user/device/config is the fastest root cause after a change — but it yields workarounds, not always root cause, so note that. **Down-for-everyone vs just-me** is your first bisection: everyone → server/SaaS/identity side (status page, KEDB, escalate); one user → endpoint/local-network/account side.

## Pick a direction, don't crawl every layer
- **Divide-and-conquer** (start in the middle, usually L3): `ping` then `traceroute`/`mtr` — succeeds ⇒ go up the stack; fails ⇒ go down. Most efficient default.
- **Top-down** when the symptom is clearly app-level; **bottom-up** for old/physical hardware (a working layer implies the ones beneath it are fine).
- **Follow-the-path** to shrink scope to only the hops on the actual forwarding path; **move-the-problem** (swap cable/port/device) to corner a hardware fault.

## Tool truths
- **Latency ≠ loss.** A single `traceroute` is a point-in-time snapshot and lies about intermittent faults; use **`mtr` / `pathping` / PingPlotter** to watch per-hop loss over time. Mid-path hops showing loss but later hops clean = ICMP deprioritised, not a real fault.
- **Bypass the local cache:** `nslookup`/`dig` query the resolver directly; flush DNS and browser cache before blaming the app.
- **Intermittent = a hidden specific condition** (a traffic pattern, timing window, temperature, one VLAN). If it isn't present when you test, you cannot isolate it — capture it when it fires (logging, packet capture, PingPlotter left running) rather than chasing it cold.

## SaaS / SSO faults — decode, don't guess
Login failures are usually a token or trust problem, not a password. Decode the SAML assertion (`base64 --decode | xmllint --format`, or **SAML-tracer** in the browser) and read, in order: **NotBefore/NotOnOrAfter** (clock skew — sync NTP; tolerance is ~5 min in Entra), **Audience** vs SP EntityID, **Destination/ACS URL** (http/https or trailing-slash mismatch), **Issuer**, and **X509 cert expiry** (`openssl x509 -noout -enddate`). IdP "success" but SP rejects ⇒ IdP-side values/cert; SP rejects before identity ⇒ ACS/metadata; login works but "access denied" ⇒ user attribute/role mapping. Never log NameID, emails, or keys.

## Verify, then it's a KEDB entry
"It should work now" isn't done — have *them* reproduce the original action. A reproducible fault that recurs is a known error: hand the symptom + isolating test + fix to `helpdesk-knowledge`. Deep endpoint/VPN/IdP internals → `helpdesk-endpoint-network`.

Go deeper: Cisco Press, *Troubleshooting Methods for Cisco IP Networks* (the six structured approaches); Scalekit, *SAML Debugging Handbook 2026*.
