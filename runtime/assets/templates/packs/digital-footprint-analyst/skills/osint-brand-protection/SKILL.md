---
name: osint-brand-protection
parent: footprint-core
description: Brand-abuse investigation — triage lookalike domains by weaponization signals, cluster attacker infra, and package takedowns that registrars actually action.
metadata: {"player-one": {"emoji": "🛡️", "always": false}}
disable-model-invocation: true
---

# Brand abuse: triage, cluster, take down

## Detect before weaponization
A registered lookalike isn't the event — the TLS cert is. Every public cert hits Certificate Transparency within seconds of issuance, often before the phishing page deploys or the first lure sends. Watch CT (crt.sh API / certstream) for your marks, not just DNS zone fuzzing. This moves detection from "victim reports it" to hours/days of lead time. Generate the permutation set with dnstwist's 21 algorithms (omission, homoglyph/IDN, combosquat, bitsquat, wrong-TLD) but treat that as the candidate pool, not findings.

## Triage by infrastructure, not by name similarity
Most lookalikes are defensive/speculative registrations or parked junk. Don't burn takedown effort on them. Escalate on what the attacker *built*, in roughly this order of severity:
- **A record resolves + live HTTP content** → infra exists. Scrape the HTML for credential forms, your brand strings, and `<form action>` posting to a foreign domain.
- **MX record configured** → the single sharpest signal. There is exactly one reason to put MX on a copycat domain: to send/receive mail. Treat active MX as near-confirmed BEC/phishing intent even with no live page yet.
- **Public CA cert (esp. Let's Encrypt)** → HTTPS provisioned; site shows the padlock and dodges browser warnings. Let's Encrypt dominates phishing because it's automated.
- **Threat-feed hit** (URLhaus, OpenPhish, PhishTank, Google Safe Browsing, VirusTotal) → promotes Likely → Confirmed.
No single signal convicts; the *combination* does. A resolving domain with login clone + LE cert + MX is an emergency, not a watch item.

## Cluster the operator before you report one URL
Attackers reuse infrastructure. Pivot to find the rest of the campaign so one report covers many:
- **Favicon hash** — MurmurHash3 of the copied favicon, searched on Shodan (`http.favicon.hash:-12345678`) or Censys, surfaces every host serving that exact icon across unrelated IPs/registrars. Best single pivot for cloned-page kits.
- **Passive DNS + IP history** finds siblings on the same box; for Cloudflare-fronted sites, historical A records / subdomain leaks expose the origin.
- WHOIS is mostly redacted post-GDPR — stop expecting registrant names. Pivot on registrar reputation, nameserver, cert SANs, and reused HTML/JS artifacts instead.

## Package the takedown for the right desk
Registrars have a financial disincentive to suspend (lost renewal) and no SLA — so the package must make inaction the harder choice. Sequence: **host/CDN abuse desk first** (fastest, and a TOS violation is unambiguous) → registrar (cite the specific RAA / DNS-Abuse-Framework clause, not "this is bad") → registry. ICANN cannot take down domains — don't waste a cycle there; an ICANN *compliance complaint* only pressures a non-responsive registrar. Always parallel-submit to Safe Browsing / SmartScreen / APWG to kill reach while the host stalls. Evidence package: timestamped screenshot, full URL, captured page source showing the credential form, WHOIS snapshot, VT/feed detections. Capture fast and report immediately — median phishing campaign does most damage in hours, and ~84% of victims click within ten minutes.

## Platform impersonation gotchas
Trademark beats "impersonation." On Meta and LinkedIn, an unregistered-mark complaint gets dismissed as a *business dispute*; the trademark-specific form (with registration number) is a different, faster pipeline. X enforces a de-facto **rule of two** — needs two-plus deception elements (lookalike handle + stolen avatar + misleading bio), one alone won't trigger removal. Expect first-pass auto-rejection on all platforms; resubmit with varied framing.

Go deeper: dnstwist (github.com/elceef/dnstwist) for the permutation engine; PhishFence's domain-risk-scoring writeup for the multi-signal triage logic.
