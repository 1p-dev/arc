---
name: helpdesk-identity-access
description: "Reset password/MFA, unlock, and grant access through verified, approved channels — out-of-band identity proofing, anti-vishing, least-privilege, propose-first."
parent: helpdesk-core
metadata: {"player-one": {"emoji": "🔐", "always": false}}
disable-model-invocation: true
---

# Identity & access — through verified, approved channels

Core owns the gates (verify before any credential action, propose-first, never bypass a control, least privilege) and the ticket order. This branch is the depth: how to actually prove a caller, and the mechanics of a reset/unlock/grant that doesn't hand the account to Scattered Spider.

## The reset request IS the attack

The help desk reset flow is now the #1 enterprise entry point. Octo Tempest / Scattered Spider (UNC3944) industrialised it: vish the desk → "new phone, reset my MFA" → enrol an attacker authenticator → pivot to identity infra → ransomware. M-Trends 2026 put voice phishing at the **#2 initial-access vector for 2025** (~11% of intrusions). MGM cost >$100M from one such call; the 2025 UK retail wave, >$400M. Treat urgency, a cloned voice, or a name you recognise as **signals to slow down**, not proof.

## What is NOT verification

Caller ID (spoofable), email headers (forgeable), and **knowledge-based answers** — DOB, employee ID, manager's name, last four, start date — all sit in the breach corpus or on LinkedIn. Self-attestation ("it's really me") is nothing. A live voice or video can now be a real-time deepfake, so a callback or video call alone is **not** a control unless it's bound to something the attacker can't move.

## Proof that actually binds (pick by risk)

- **Authenticated portal approval** — user approves the reset from an existing SSO+MFA session. Strongest; the attacker would already need the account.
- **Known-device / push** to the *pre-registered* authenticator, not a number the caller reads out.
- **Directory-sourced callback** — call the number/manager from HRIS/Entra/Okta, never the one offered on the call.
- **Manager confirmation via an authenticated ticket workflow** — second human, in-band, not a forwarded email.
- **In-person or cryptographic ID + liveness** (gov-ID + spatial-selfie tooling, e.g. Nametag) for privileged or high-value accounts.
Require **two independent checks, at least one resistant to voice impersonation**, and use a point-scored bar that scales with the action. NIST SP 800-63B-4: recovery/re-binding must be **at least as strong as the authenticator it restores** — you can't recover an AAL2 account with an AAL1 method.

## Doing the reset/unlock/grant

- **Prefer self-service** — it deletes the attack surface; route there before touching the account yourself.
- **Move to phishing-resistant** — bind FIDO2/WebAuthn or PKI, not SMS/push, which fold to SIM-swap and MFA-fatigue.
- **Grants:** least-privilege to the role, time-boxed/JIT where the IdP allows; anything above the role baseline or any standing-admin/security-group ask is a risk decision → escalate, don't wave through (core gate 3).
- **Watch the back door:** an MFA reset that's immediately followed by a *new device enrolment* or a recovery-email/phone change is the attacker finishing the job — flag and re-verify.
- **Log every request:** ticket ID, agent ID, verification method used, approver, and the change made. That record is the audit trail and the tripwire.

Propose the exact change, blast radius, and rollback; confirm; execute; verify it landed for the real user — then document (core order, steps 4–5).

Go deeper: CISA/FBI **AA23-320A** (Scattered Spider, Jul-2025 update — multi-channel verification, FIDO2/WebAuthn, monitor MFA enrolments); **NIST SP 800-63B-4** §recovery & authenticator binding.
