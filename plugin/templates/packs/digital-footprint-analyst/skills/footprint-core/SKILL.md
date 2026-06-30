---
name: footprint-core
description: "The always-applies method for digital-footprint OSINT — the capture/verify/pivot gates, the order of infrastructure pivots, and the router to each investigation branch."
metadata: {"openclaw": {"emoji": "🔎", "always": false}}
disable-model-invocation: true
---

# Footprint OSINT core method

The spine of every investigation and the **router** for this craft's branches. What always applies is below; load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Capture before you analyse.** DNS records, certificates, and live pages mutate or rotate — re-pull tomorrow and the evidence is gone. Archive the raw artifact (Wayback/archive.today, a saved response, a screenshot) *and* note the timestamp and source before you reason about it. The archived copy is the evidence; the live page is a lead.
- **Two independent sources, or it's a lead.** A single record is an assertion. Promote to a finding only when a second, independent source agrees. Run verification on three axes (Berkeley Protocol): source (who/what published it), technical (metadata, headers, timestamps), content (does it cohere). State confidence; never launder inference into fact.
- **Pivot, don't guess.** Every link in the chain — this domain to that IP, this registrant to that domain — must rest on a record you can re-pull. Contradictions between sources are signal, not noise: that gap is usually the work.

## Order of pivots

1. **Registration** — RDAP first (structured JSON, no captcha/rate-limit theatre); fall back to WHOIS. Then **historical** WHOIS/RDAP — pre-GDPR registrant emails, the org name now redacted, the nameserver in place before a takeover. History beats the current record almost every time.
2. **Passive DNS** — domain→IP and IP→domain, current and historical. This is the core clustering pivot; nameserver-sharing is a third angle.
3. **Certificate transparency** (crt.sh) — SANs leak subdomains that never hit public DNS; org-name search finds sibling domains.
4. **ASN / hosting** — who actually controls the IP block, dedicated vs. cloud.
5. **Then the branches** — website intel, exposure, abuse, breach, links.

## False-positive traps (the ones that burn you)

- **Cloud/CDN IPs name the provider, not the operator** — Cloudflare/AWS/GCP/Azure addresses resolve to a datacenter, never the customer. Geolocation on them is meaningless.
- **Free/bulk nameservers and registrars** (NameCheap, NameSilo) carry millions of unrelated domains — shared use is not a link.
- **TXT records reveal the tech stack, not ownership**, and survive a tenant change until purged. Shared hosting puts thousands of unrelated sites on one IP.

## Passive and lawful by default

Public, lawful sources only. Active scanning, login, or anything that touches the target is a scope decision made before — not during — the work. No offensive ops, no illegal access, no impersonation.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| live website intel — archives, headers, tech stack, content diffs | `osint-website-analyst` |
| backlinks, referral graph, relationship & network mapping | `osint-backlink-investigator` |
| passive attack surface — exposed services, misconfig, posture | `osint-security-auditor` |
| typosquats, impersonation, fake profiles, takedown packaging | `osint-brand-protection` |
| breach / leak / stealer-log monitoring (defensive, lawful) | `osint-dark-web-monitor` |

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
