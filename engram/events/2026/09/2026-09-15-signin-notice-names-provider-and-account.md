# The "can no longer sign in" notice names the provider and the account (2026-09-15)

Operator report, verbatim: "i got a dashboard notification about an account that count sign in anymore (but the panel just said 'default' cant login or something, it was xai - it should have used the provider and account name obviously.. or some better info - make sure this doesnt break ui with weird calls".

## What it was

The dashboard row is `ui/src/components/dashboard/DeadProviderAlert.tsx`, fed by `providers.health`. It rendered `issue.label || issue.provider`, and `label` came from `runtime/src/gateway/server-methods/provider-health.ts`, which derived it as `authProfileDisplayName(credential) ?? profileId.slice(after ":")`. For an xAI account with no operator-authored name that is the string `default`. Nothing on the row said xAI, and nothing said which account.

xAI is the provider it surfaced on because xAI has no usage reader: `PROVIDER_LABELS` (`runtime/src/infra/provider-usage.shared.ts`) is typed `Record<UsageProviderId, string>` and carries only the nine providers with usage panels, so nothing anywhere else on the page named it either.

Three surfaces derived the account's name independently and disagreed: the health projection (account half only), `provider-terminal-notices.ts` (its own `PROVIDER_LABELS` lookup plus a title-case fallback), `provider-discovery-notices.ts` (`providerDisplayName`, which answers "xAI (Grok)").

## The fix

New canon fact, `runtime/src/canon/provider-account-subject.ts`: the provider's consumer label (`xai` is "xAI", `openai-codex` is "ChatGPT subscription") plus the account-label precedence under it -- the operator's account name, then the sign-in email, then the profile id's tail, which is a last resort and never the whole subject. `PROVIDER_LABELS` is now a derived view of that table. All three emitters call it, and the health issue carries a composed `accountSubject` so the UI cannot re-derive a different name.

Reason words joined `canon/oauth-refresh-codes.ts`, the vocabulary's owner: the sense an operator can distinguish (expired / revoked / refused / cannot refresh / unknown) and a sentence fragment per sense, so no surface shows a raw code.

The alert issues no RPC -- its only action is a link to `/admin/providers` -- and a test now pins that, because a "Reconnect" button on a row that can list several dead accounts would have to pick a provider for the operator.

## Still open

`OAuthRefreshFailureState["code"]` (`runtime/src/agents/auth-profiles/types.ts:68`) is narrowed to the single literal `"refresh_not_supported"`, so the real structured code never reaches the store. `runtime/src/agents/auth-profiles/oauth.ts:574` already computes it (`describeOAuthRefreshExchangeError(error).code`) and writes it to the OAuth debug log only. Until that is persisted, a notice can say "cannot refresh itself" or "the provider refused its stored sign-in", but never "its sign-in expired" or "the provider revoked it" -- the two an operator would act on differently. Widening it means touching the refresh commit path and reconciling a second code vocabulary (`refresh_credential_rejected`, `provider_rejected`, `rate_limited`, `provider_unavailable`) against `OAUTH_REFRESH_RECOGNIZED_CODES`.

Also unmerged: `providerDisplayName` (`runtime/src/agents/providers/provider-issue.ts`) still keeps its own label table for failure and fallback PROSE ("Reconnect ChatGPT"), and the UI keeps `PROVIDER_DISPLAY` in `ui/src/components/settings/ProvidersSection.tsx`. Folding those into the canon table changes fallback-card copy across the model-fallback surfaces and was out of this lane's scope.
