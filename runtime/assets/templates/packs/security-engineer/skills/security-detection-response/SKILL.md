---
name: security-detection-response
parent: security-core
description: "Field notes for blue-team runtime work: passive attack-surface/OSINT mapping, evasion-resistant detection engineering (ATT&CK, Sigma, alert tuning), and incident triage that doesn't burn evidence."
metadata: {"player-one": {"emoji": "📡", "always": false}}
disable-model-invocation: true
---

# Attack surface, detection & response

security-core owns assume-breach and the authorised-scope line. This is the runtime craft on top of it.

## Passive attack-surface / OSINT
- Certificate Transparency (crt.sh, certspotter) is the highest-yield passive source: every TLS cert leaks its hostnames, so CT logs are a public index of `dev.`, `staging.`, `vpn.`, `internal.` hosts nobody meant to publish. No packets touch the target. Cross with passive DNS (subfinder/amass passive mode), then `httpx`/`dnsx` to resolve and tech-fingerprint live.
- The win is treating recon as a *loop*, not a phase — diff the asset set on a schedule; new JS, params, and subdomains appear continuously, and the dangerous asset is the one nobody knew shipped.
- Hosts that appear in CT/passive-DNS history but no longer resolve are the prize: dangling/forgotten records are the subdomain-takeover surface. Detect by fingerprinting the CNAME target's HTTP response against `can-i-take-over-xyz` (GitHub Pages, S3, Azure App Service/Traffic Manager, Heroku, Fastly, Shopify all allow first-come name claiming). That list is a moving snapshot — providers patch claim behavior, so re-verify, don't trust the table.

## Detection engineering
- Detect behavioral invariants, not procedures. Map to ATT&CK but ignore heatmap "coverage %" — a green map of 200 techniques says nothing about effectiveness; procedures (exact tool/command) are what an adversary changes for free. CTID's *Summiting the Pyramid* is the method: find the **spanning set** — observables that fire regardless of implementation — and build exclusions only on fields the adversary *can't* cheaply alter. Accept the robustness-vs-accuracy tradeoff explicitly.
- Highest-signal host patterns: anomalous parent→child (Office/Outlook/browser/Java spawning cmd/powershell/mshta), LOLBins (certutil, regsvr32, mshta, rundll32) with encoded args, execution from user-writable paths (Temp, AppData). Correlation beats any single binary — LOLBin *plus* outbound connection in the same window, or right after a suspicious sign-in, is the real alert.
- Run detections as code (Sigma → pySigma → KQL/SPL/EQL): version-control, CI syntax-validation, and **false-positive regression tests against synthetic logs** so a tuning change can't silently kill a true positive.
- Use the Palantir ADS skeleton per detection: Goal, ATT&CK categorization, Strategy Abstract, Technical Context, **Blind Spots & Assumptions** (how it fails to fire / gets evaded), known False Positives, Validation (reproduce a true positive — if you can't, the rule is unworkable, kill it), Priority, Response.

## Alert tuning
- World-class SOCs hold false-positive rate under ~10%. Past that, analysts learn to ignore the rule — alert apathy is the actual failure mode, not the miss.
- Baseline over 90 days, not 30, to catch monthly/quarterly cycles. Exclusions are the most-misused lever: scope them to immutable fields, never broaden until a rule goes quiet.

## Incident response
- Triage (minutes: escalate or not) ≠ investigation (hours–weeks: scope, root-cause). Don't conflate.
- Capture RAM **before** containment/reboot — running processes, decrypted keys, live connections, and fileless implants live only in memory. Pulling power destroys them. Collect in order of volatility.
- Don't eradicate before scope is known. Kick the attacker before you've mapped every persistence path and they're back in 24h via another door. Speed limits damage; precision prevents re-entry — name which you're trading.

Go deeper: Palantir's [Alerting & Detection Strategy framework](https://github.com/palantir/alerting-detection-strategy-framework) and CTID's [Summiting the Pyramid](https://ctid.mitre.org/projects/summiting-the-pyramid/).
