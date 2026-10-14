---
name: helpdesk-endpoint-network
description: "Deep first-line diagnostics for endpoints, MDM enrolment, VPN, printers, and IdP/SSO connectivity — isolate the layer, read the right log, propose the fix."
parent: helpdesk-core
metadata: {"player-one": {"emoji": "💻", "always": false}}
disable-model-invocation: true
---

# Endpoint & network diagnostics

Core owns the gates (verified identity, propose-first, never bypass a control) and the ticket order. This branch is the layer-isolation depth: which log to read, which number to check, which fix to *propose*. Re-enrolment, token renewal, and config pushes are consequential changes — draft, confirm, then execute.

## MDM enrolment
- **APNs is the heartbeat.** A device that "lost MDM" is usually a push path broken, not a server fault. Outbound TCP **5223** (with **443** fallback) device→Apple; **2197/443** server→APNs. TLS-inspection middleboxes silently kill push — Apple detects interception and drops the connection; **bypass the whole 17.0.0.0/8 block**, don't just allow ports.
- **macOS ADE:** `sudo profiles renew -type enrollment` re-pulls the DEP profile; `sudo profiles show -type enrollment` confirms assignment. A "not assigned" device isn't synced into ABM/ASM — fix at the org tier, not the endpoint. Tail `mdmclient` in `log stream`. Keychain loss after Migration Assistant orphans enrolment — re-enrol clean.
- **Windows Autopilot `0x80180014`** = the join is *blocked*, not broken: enrolment restriction treats it as personal/BYOD, missing Intune licence, or stale Entra tenant on the hash. Check device-type restrictions first. ESP "failing" is usually a slow/broken required-app or script hitting the timeout — exclude the app, don't widen the window blindly.

## VPN — it connects, then dies
- Connects but stalls moving data ≈ **fragmentation**, not auth. IKEv2 **error 809** with large IKE_AUTH packets is the tell. On Windows AOVPN set `EnableServerFragmentation=1` under `...\RemoteAccess\Parameters\Ikev2\` (RFC 7383; look for `IKEV2_FRAGMENTATION_SUPPORTED` in IKE_SA_INIT). Otherwise **clamp MSS** at the gateway — TCP-only; UDP can't be clamped, so path-MTU still bites.
- Working tunnel, nothing resolves = **DNS/route**, not VPN. Check per-interface DNS, suffix search order, and interface metric; split-tunnel that omits a needed subnet (or overlaps the home LAN) looks "up" but routes nowhere.

## Printers
- Isolate: **port 9100** (raw) vs **631** (IPP) — security teams increasingly drop 9100. Confirm IPP is enabled *on the device* (often off by default) and the printer is Mopria-certified before blaming the driver. Self-signed/untrusted print-server cert breaks IPP connect.
- Heading driverless: from **1 Jul 2026** Windows prefers its inbox IPP class driver over third-party on new installs (Windows Protected Print). Stop hand-installing Type-3 drivers where IPP-class works.

## IdP / SSO
- **Clock skew** rejects an otherwise-valid SAML assertion ("not yet valid"/"expired") — NTP both ends; containers must inherit host time; tolerance is usually 1–2 min. Suddenly broke after IdP maintenance = **cert rotation**; re-import metadata. `InvalidNameIDPolicy` = SP and IdP disagree on NameID format. Decode the assertion before guessing.

Advisory, not authoritative: identity, enrolment-restriction, and TLS-bypass changes are security decisions — propose and escalate, don't self-approve.

Go deeper: Apple "Use Apple products on enterprise networks" (HT101555) for the canonical port/host list; Richard M. Hicks on Always On VPN & IKEv2 fragmentation for the registry-level fix.
