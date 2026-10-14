---
name: osint-security-auditor
parent: footprint-core
description: "Passive attack-surface mapping — what's exposed, what's misconfigured, and which of it an attacker reaches first."
metadata: {"player-one": {"emoji": "🔐", "always": false}}
disable-model-invocation: true
---

# Passive attack-surface intel

Core already gave you DNS/cert/RDAP pivots and the cloud-IP traps. This is the exposure layer: read it through a defender's eyes, never touch the target. Scanner data ages — Shodan/Censys may be days stale and the service is already abused or gone. Treat every hit as a lead to re-confirm against a fresh artifact, not a finding.

## The pivots that actually find the hidden asset

- **Favicon hash is the strongest clustering pivot you're not using.** Orgs reuse one favicon across main site, staging, internal tools, forgotten boxes. Hash it (MurmurHash3) and search `http.favicon.hash:<hash>` (Shodan) / `services.http.response.favicons.md5_hash` (Censys) / `icon_hash` (FOFA). This surfaces hosts no DNS brute-force or CT log will — bare-IP boxes with no name at all. Same trick exposes default admin-panel and C2 favicons.
- **Origin behind Cloudflare/CDN leaks via its own cert.** The origin box still serves a TLS cert for the real domain. Search internet-wide cert scans (Censys `services.tls.certificate.names`) for the domain, then check which raw IPs present it and don't restrict to CDN ranges — that's CloudFlair's whole method. Backstop: historical A records from *before* the WAF (passive DNS history) and a `dev`/`auth` subdomain that CNAMEs straight to origin.
- **Expired/stale certs mark abandoned infrastructure.** `org:<x> ssl.cert.expired:true` and old copyright strings flag the forgotten internet-facing box — the one nobody patches. That's where the real risk sits, not the maintained flagship.

## Misconfigs ranked by what they actually hand over

Not all exposure is equal. In order of how fast it ends the game: exposed `.git/` dir (full source + often hardcoded creds — almost always a deploy-workflow error, not a Git bug) → reachable `.env` → world-listable S3/cloud bucket (`ListObjects` for Everyone) → Kubernetes/edge control planes: kubelet `:10250` unauth = exec into any pod, etcd / API server `:6443` = every secret. A bare admin login on a non-standard port outranks ten informational headers. Rank findings by impact-on-compromise, not by count.

## Defensive posture — read it, don't just list it

- **CT logs are a two-way mirror.** Every public cert lands in CT within seconds. You read them to find shadow IT/staging; a mature defender *monitors* them for rogue/look-alike issuance. Absence of that monitoring is itself a posture finding.
- **Cheap maturity tells:** `/.well-known/security.txt` present, DMARC at `p=reject` (not `none`), no expired certs in inventory. Their absence signals an org that also isn't watching its edge.

## What moves the needle in 2025/26

Edge devices and VPNs are the attack surface now — initial access via Citrix/Ivanti/Fortinet/F5/VMware rose ~8x (3%->22%, Verizon DBIR). ~40% of exploited CVEs are 4+ years old, so an unpatched legacy edge box beats any zero-day worry. And the timing gotcha: mass scanning for a vuln often *precedes* its CVE disclosure by a median ~11 days (GreyNoise) — a surge against one of your ports is an early-warning signal, not background noise. To tell targeted from noise, check the source IP against GreyNoise: tagged mass-scanner/`masscan` = deprioritize; not seen scanning everyone else = it's about you.

Go deeper: GreyNoise *Mass Internet Exploitation Report* (greynoise.io/blog) for the timing/edge-device data; christophetd/CloudFlair (GitHub) for the cert-to-origin method.
