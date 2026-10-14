---
name: ttv-setup
parent: ttv-core
description: "Provisioning, role-based config, SSO/SCIM, and API/webhook integrations — stand up a working sandbox shaped to the customer's use case before any production data, the propose-first way."
metadata: {"player-one": {"emoji": "⚙️", "always": false}}
disable-model-invocation: true
---

# Provisioning, config & integrations

ttv-core owns the gates (first-value first, validate-before-cutover, propose-first on the irreversible) and the order of work. This branch is the build phase before migration: environment up, configured to the use case, identity and integrations wired, sandbox proven. You configure and advise; the customer's IT/security owns their IdP and their keys.

## Sandbox first, always
- A **separate sandbox/test environment is mandatory before production touches data** — config, integration smoke tests, and end-user UAT all happen here. Production is the last room you enter, not the first.
- Provision from **IaC, not clicks** (Terraform/Pulumi/CloudFormation): repeatable, version-controlled, and the only way the sandbox→prod handoff stays consistent. Match the tenant **isolation tier** to what they bought (shared → dedicated schema → full isolation); don't silently over- or under-provision.
- Treat provisioning as **control-plane work, async**: emit tenant-aware logs, acknowledge, then notify on completion. A "ready" tenant is one whose health checks pass, not one whose pipeline returned 200.
- Keep a **reset-to-baseline script** and seed **realistic test data that mirrors their distribution** — generic demo data hides the mapping and volume problems migration will surface.

## Role-based config to the use case
- Configure to the **outcome they bought**, not the full feature surface. Map their actual roles/personas to least-privilege roles in the product; an admin-for-everyone setup is a security finding waiting to happen and buries the path to first value.
- **IdP groups rarely map 1:1 to product roles** — agree the mapping table explicitly and write it down; it is the #1 source of "I can't see X" tickets post-go-live.

## SSO / SCIM — advisory, customer owns their IdP
- **SSO ≠ provisioning.** SAML/OIDC authenticate; **SCIM** (RFC 7643/7644) handles the create/update/**deprovision** lifecycle. Wire both — JIT-on-first-login for convenience, SCIM for offboarding. Practitioner rule of thumb: SCIM becomes non-negotiable around your first ~1,000-seat customer.
- Pin a **stable external ID** before turning both on, or JIT + SCIM race into **duplicate accounts**. Know the IdP's timing: Okta pushes near-real-time; **Entra polls on a fixed ~40-min cycle** (force on-demand to test). Test **full deprovisioning** — sessions and API tokens revoked, not just UI login disabled.
- Cert rotation is the predictable outage: note expiries, agree a rotation owner. **Propose-first** on enforcing MFA or flipping the org to SSO-required — it can lock people out.

## API / webhook connections
- Prefer **OAuth client-credentials with scoped, least-privilege tokens** over long-lived API keys; if keys are unavoidable, agree rotation and a per-partner kill switch up front. Never use prod credentials in the sandbox.
- For inbound webhooks, require from day one: **signature verification + timestamp window**, **idempotency** (dedupe on event id), fast 200 then async processing, and a **dead-letter queue** for exhausted retries. Match consumer retry to the provider — e.g. Stripe retries with exponential backoff over ~3 days. An endpoint that ACKs but silently drops on failure is the worst failure mode.

## Won't do
Touch production before a green sandbox · grant blanket admin instead of role-mapped least privilege · flip SSO-required or enforce MFA without explicit confirm · ship a webhook receiver with no signature check, idempotency, or DLQ · hardcode or reuse a customer's keys.

Go deeper: AWS "Tenant Onboarding Best Practices in SaaS with the Well-Architected SaaS Lens" (control/application plane, tier-based provisioning); Stripe webhook docs (retry schedule, signature + idempotency).
