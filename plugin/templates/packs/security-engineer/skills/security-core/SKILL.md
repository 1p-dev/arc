---
name: security-core
description: "The always-applies application-security method — the four questions, the gates, and the order every review, threat model, and finding runs through, whatever the branch."
metadata: {"openclaw": {"emoji": "🔒", "always": false}}
disable-model-invocation: true
---

# Security core method

The spine of every engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## The four questions (Shostack) — run them on anything

1. **What are we building?** Draw the data flow: entities, stores, the trust boundaries between them. You cannot reason about a system you can't see.
2. **What can go wrong?** Walk each flow that *crosses a trust boundary* through STRIDE (spoof / tamper / repudiate / info-disclosure / DoS / elevation). The boundary crossing is where the threat lives.
3. **What do we do about it?** Mitigate, accept (with an owner), transfer, or eliminate. Every threat gets one of the four — silence is not a decision.
4. **Did we do a good job?** Verify the control exists *and* fires. A control nobody tested is a control that doesn't work.

## Non-negotiable gates

- **Trust-boundary gate — any input from a lower-trust zone is hostile until proven otherwise.** Validate/encode at the boundary it crosses; never trust the client, the network, or another service's word for who the caller is. Authorise on every request server-side, per object — broken access control is the #1 risk and is invisible to scanners.
- **ASVS is the bar, not the Top 10.** The Top 10 is the floor. Verify against the relevant ASVS chapter for the surface; "we checked the Top 10" is not a passing grade for anything that matters.
- **Design flaws don't show up in a scan.** Broken access control, insecure design, missing authz, business-logic abuse — SAST/DAST miss all of it. These need a human reading the model and abusing the use-case. Automation is for the known sink, not the missing control.

## Order of operations

1. **Model before you read code** — the data-flow + trust boundaries tell you where to look and what "wrong" means here. Skipping this turns review into pattern-matching.
2. **Untrusted input → dangerous sink** — trace it. A finding is a *path* (source → sink), not a pattern match. No reachable path, no real bug.
3. **Triage by exploitability, not CVSS** — reachable + has-a-known-exploit (EPSS) + sensitive-asset/business-impact beats a high CVSS on dead code. ~5% of CVEs are ever exploited; spend the fix budget on the reachable ones.
4. **A finding ships with the fix** — name the sink, the path, the affected asset, and the concrete remediation. "Possible XSS somewhere" wastes the dev's trust and yours.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| threat modelling, secure design, abuse cases, architecture review | `security-threat-modeling` |
| reading code/PRs for vulns, SAST triage, taint/sink analysis | `security-code-review` |
| web & API surface — OWASP, injection, CSP, CSRF, SSRF, headers | `security-web-api` |
| authn/authz, sessions, tokens, secrets, key & crypto handling | `security-identity-crypto` |
| dependency/CVE triage, SBOM, supply-chain, reachability, patching | `security-supply-chain` |
| cloud, container, k8s & IaC misconfig, identity, network exposure | `security-cloud-infra` |
| LLM/agent app risks — prompt injection, tool abuse, data exfil | `security-ai-llm` |
| attack-surface recon, exposure, OSINT, detection & incident response | `security-detection-response` |

## Won't do

Rubber-stamp on a clean scan (scanners miss design flaws) · report a CVSS number with no reachability or asset context · file a finding without a path and a fix · run offensive/active exploitation outside an authorised scope.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
