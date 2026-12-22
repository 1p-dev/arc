---
title: Owner-only billing setting for routers and custom connections (A-1129-01)
date: 2026-11-30
tags: [billing, routers, custom-providers, auth-profiles, routability, gateway, ui]
---

# Owner-only billing setting for routers and custom connections

Router and custom connections can carry an operator-only billing setting at connection default and per-model override scope (`D-1130`, `A-1129-01`).

## Key files and boundaries

- **Canon & UI mirror:**
  - `runtime/src/canon/owner-billing.ts` defines the modes (`pay_per_use`, `flat_rate`, `free`), `OWNER_BILLING_BY_OPERATOR = "operator"`, case-insensitive per-model resolution (`resolveOwnerBilling`), billing phrase mapping (`flat_rate -> "in_your_plan"`, `free -> "free"`, `pay_per_use -> "pay_per_use"`), and hold/cost predicates.
  - `ui/src/lib/ownerBilling.ts` is the zero-import UI mirror pinned by `runtime/src/canon/owner-billing.ui-parity.test.ts`.
  - `runtime/src/canon/billing-phrase.ts` accepts optional `ownerBilling` in `billingPhraseOfRow`.
- **Persistence & leaf reader split:**
  - `AuthProfileStore.ownerBilling?: Record<string, OwnerBillingSetting>` in `runtime/src/agents/auth-profiles/types.ts` and `store.ts` (`GATEWAY_STORE_KEYS`), preserved across operator reconnect upserts (`upsert-with-lock.ts`), cleared when a non-operator replaces a key (`providers.connect`) or changes an endpoint (`providers.set`), and pruned on profile removal (`integrity.ts`).
  - `runtime/src/agents/auth-profiles/owner-billing-read.ts` is a zero-store-import, zero-plugin-metadata-import leaf reader (`supportsOwnerBillingProvider`, `resolveStoredProfileOwnerBilling`, `accountOwnerBillingView`) so turn-path modules stay within `plugin-graph-budget`.
  - `runtime/src/agents/auth-profiles/owner-billing.ts` provides locked mutations (`setAccountOwnerBilling`, `setModelOwnerBilling`, `clearModelOwnerBillingOverrides`, `clearProviderOwnerBilling`), scoped to uncurated router/custom connections and rejecting all curated catalogue providers (including `player-one-provider`), machine, fixture, and voice-only providers.
- **Routing, cards, cost, and whoami:**
  - `routability.ts`, `model-billing.ts`, `account-plan-predicate.ts`, `account-plan-cost.ts`, `pi-embedded-runner/run.ts`, `subscription-served.ts`, `model-picks.ts`, `chat-row-routability.ts`, `kept-out-providers.ts`, `kind-sources.ts`, `provider-access.ts`, `not-routable-annotation.ts`, `model-purposes.ts`, `model-purpose-lists.ts`, `onboard-status.ts`, and `whoami-tool.ts` all read per-model `ownerBilling`.
  - **D-1130 invariant:** Only explicit `flat_rate` or `free` clears billing-specific holds (`needsOk` / missing billing `accountYes`) for the affected model on an already-placed routable account or an allowed model. Unset (`not_set`) stays potentially billable (`pay_per_use`, except keyless local profiles which remain `free`). Changing billing never changes an account's place (unplaced accounts and newly gained kinds stay `not_routable` until the operator turns them on with Used for) and never reverses an explicit disable (`operatorDisabled`).
- **Operator-only gateway RPCs:**
  - `providers.setBilling` and `providers.setModelBilling` in `runtime/src/gateway/server-methods/providers-billing.ts`, listed in `ADMIN_ONLY_METHODS` (`method-scopes.ts`), strictly gated by `isOperatorCaller(client)` (non-operator/agent/node/app callers refused with `INVALID_REQUEST`).
  - Preserves PR #622 router-panel RPC boundaries (`routers.panel.*`).
- **UI surfaces:**
  - `ui/src/components/settings/owner-billing/{AccountOwnerBilling,ModelBillingOverrides}.tsx` mounted on Admin -> Accounts (`ProvidersSection.tsx`) and `ProviderDetailModal.tsx` (leaving #622 `RouterPanelSection` untouched).
  - `AlsoUsedAutomatically.tsx`, `chatModelSwitches.ts`, `pickerRows.ts`, and `ModelRow.tsx` display per-model billing chips (`In your plan` for `flat_rate`, `Free`, `Pay per use`) and `"Mixed billing"` headers when overrides diverge.
