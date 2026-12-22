---
date: 2026-11-17
kind: decision
tags: [vault, approval-card, vault-approval, provider-key, can-bill, consent-guard, needs-your-ok, canBill, provider-consumer, ui-vault, arc]
topic: A Vault request to use a provider API key says "This key can bill", read from the item's provider binding
---

# A Vault request to use a provider API key says the key can bill (2026-11-17)

Frank's decision (17 Nov, "1 yes", from the Arc pre-flight pass): a card that grants use of a provider API key says the key can bill. It is product-wide, not Arc's. Task: an internal plan, "Settled".

## Why the card has to say it

- A Vault `use` grant on a provider API key lets the agent's own commands call the provider with it, and so bill the account.
- The "Needs your OK" consent guard (`resolveRowRoutability`, `canon/model-routability.ts`) never sees it. It holds only Player One's own automatic uses of a provider account. Nothing under `runtime/src/vault/` reads it.
- Until now the card said who, what item, which rights. Nothing said that a yes spends money.

## The signal: the item's provider binding

`isProviderApiKeyItem` (`runtime/src/vault/provider-key.ts`): the item's kind is `api-key` or `secret-text`, and its `provenance.consumers` holds `provider:<id>`.

- Every flow that makes an item a provider credential writes that consumer: the Accounts page adding or linking a key (`providerCredentialMetadata`, `provider-credentials.ts`), the environment-key and config imports (`migration/provider-env.ts`, `migration/config.ts`) and the auth-profile import. `deleteProviderVaultCredentials` takes it off again when an account is unlinked, so it means "a provider account uses this key now", not "this was imported once". An agent cannot write it: agent-created items carry only the agent id as a consumer, and agent ids cannot hold a colon.
- One exclusion: Chutes' OAuth client secret is imported with `provider:chutes` but only refreshes sign-in tokens (`provenance.provider` is `chutes-oauth-client`), so it is skipped. The independent review found it.
- The kind drops an OAuth bundle (a signed-in account, not a metered key), a certificate and a note.
- Rejected, and why:
  - `kind: "api-key"` alone: a GitHub or Stripe token is one too.
  - The `provider` tag: every migrated credential carries it, channel tokens and plugin keys included. Their consumers are `channel:<id>` and `plugin:<id>`.
  - A title or alias: free text, so a guess.
  - The providers catalogue: it sits behind the plugin loader and the Vault service is loaded in provider forks (the module-graph note in `approval-entries.ts`), and it would miss a custom provider the operator added.
- No new field on the item.
- Known limit: a key the operator stored by hand and never connected to a provider has no binding, so it is not flagged until it is linked on Accounts. A `use` grant on it still lets commands spend.

## What shows, and when

- `accessRequestCanBill(request, itemIsProviderKey)`: an `allow` request whose actions include `use`, on a provider key. A `discover` or `read` request, a block, a decision and any other item carry nothing. (A read grant is only ever given on a secure note, so a provider key never gets one.)
- The runtime sets `canBill: true` on the `vault-approval` entry's data on the `requested` event only, so the decided card carries nothing and keeps its one line. The model-facing entry text is unchanged: the note is for the operator.
- It is also set on each pending row of `access_requests` (`listAccessRequests`), which the Vault page reads.
- UI: one line under the pending card's subline, `This key can bill: commands that use it spend on the provider account.` (`VAULT_BILL_NOTE_LEAD` and `_REST` in `ui/src/lib/vaultBillNote.ts`, shared by the card and the Vault page). The card hides it once the decision starts or is settled. The Vault Requests row shows it under "Asks to ...", and the review dialog repeats it as a warning notice where the approval is made.
- The consent guard is untouched. The bell notification text is unchanged.

## Tests

`runtime/src/vault/provider-key.test.ts` (detection), `approval-entries.test.ts` (entry data, and the service emitting it and the list carrying it), `ui/src/test/system-vault-approval-card.test.tsx` and `vault-requests-tab.test.tsx` (render). Skills: `ui-vault` and `player-one-ui` say it.

## Live check on dev-host

On Pip, ask for use of a provider API key (one connected on Accounts), for example `oc_vault access_request` with `access: use` for the `openai API key` item. The pending card in the chat shows the line under "Requests use on ...". Ask for use of a non-provider item, and the card shows no line. The Vault page's Requests tab shows the same line on the row and in the review.
