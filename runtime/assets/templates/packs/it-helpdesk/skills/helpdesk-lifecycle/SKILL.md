---
name: helpdesk-lifecycle
parent: helpdesk-core
description: "Joiner/leaver runbook — birthright provisioning, deprovisioning order, session + token revocation that actually sticks, licence reclamation, and the post-departure access certification."
metadata: {"player-one": {"emoji": "🔄", "always": false}}
disable-model-invocation: true
---

# Joiner / leaver lifecycle

Core owns identity verification, propose-first on every account change, least-privilege, and never bypassing a control. This branch is the JML mechanics — and every provisioning/revocation step here is still a **proposed** change you draft and get confirmed before executing. You advise the runbook; HR/security own the termination decision and any hold.

## The single source of truth is the HRIS, not the ticket

A joiner or leaver event should originate from the HRIS (Workday, SuccessFactors, BambooHR) → flow to the IdP (Entra ID, Okta) → fan out to apps via SCIM. A ticket that *initiates* a hire or termination is a smell: confirm it against the authoritative event before acting. Birthright access is assigned by **role/department/location attributes**, not hand-picked per person — if you're manually adding a joiner to ten groups, the dynamic-group / access-package rule is missing; flag that, don't paper over it.

## Joiner — ready on day one, nothing extra

- Provision from the **role template**: birthright groups/licences only. Anything above the role baseline is a separate, approved request (core's least-privilege gate), never bundled into the new-hire ticket "to save a round trip."
- Stage ahead of the start date, **activate on it** — don't leave a live account sitting unused for two weeks (that's a stale-credential window). Entra **Lifecycle Workflows** schedule tasks off `employeeHireDate` with day offsets; use the offset, not a manual reminder.
- First credential is a **Temporary Access Pass / one-time secret** the joiner converts to a passkey/MFA on first login — never a reused or emailed static password.

## Leaver — order matters, and tokens outlive the account

Disabling the account is **not** logout. A live OAuth/OIDC session keeps working until its access token expires; a refresh token silently mints new ones. Sequence:

1. **Disable sign-in + force session revocation first**, before anything else — this is the containment step. In Okta, clearing user sessions with `oauthTokens=true` also kills the tokens; note revoking a *refresh* token revokes its access token, but revoking an access token does **not** touch the refresh token. Where the IdP and app both support it, trigger **Universal Logout / Global Token Revocation** (the CAEP/RFC 9700 path, GA across Okta + Auth0 in 2025) so federated app sessions die too — SAML/OIDC SSO does not propagate a logout on its own.
2. **Preserve before you delete.** Convert the mailbox to **shared** (no licence cost) or set delegation/forwarding to the manager; the deleted user's OneDrive is retained 30 days by default (configurable to 10y) and the manager auto-inherits it. If the mailbox is on **litigation hold**, do **not** purge — deletion makes it an *inactive mailbox*; clear with legal first (hold needs Exchange Online Plan 2 / E3+E5).
3. **Then** remove group memberships, **reclaim licences**, and disable — defer hard-delete past your retention window. Entra Lifecycle Workflows off `employeeLeaveDateTime` chains *Remove from all groups → Revoke all refresh tokens → Remove all licences → Delete user* on offsets.
4. **Hunt the non-SSO accounts.** SCIM only reaches connected apps; locally-provisioned SaaS logins, shared/service accounts the leaver knew, API keys, and personal-device MDM are where access survives. ~40% of leavers keep a path into at least one app — these are why.

## The thing everyone skips: the certification

Disabling on day zero is the easy 80%. Run an **access certification 30–60 days post-departure** against every system and reconcile to the HRIS — orphaned/stale-enabled accounts (commonly ~25% of an estate, no login in 90+ days) are the audit and breach exposure. A leaver isn't *done* at disable; it's done at the clean recert.

## Won't do

Provision or revoke off an unverified ticket instead of the HRIS event · grant a joiner above their role baseline · delete a mailbox under hold without legal sign-off · treat account-disable as session-kill · skip the post-departure recert.

Go deeper: Microsoft Entra ID Governance — *What are lifecycle workflows* (learn.microsoft.com/entra/id-governance) for joiner/leaver task + trigger mechanics; Okta *Revoke Tokens* guide + the Universal Logout / RFC 9700 model for revocation that propagates.
