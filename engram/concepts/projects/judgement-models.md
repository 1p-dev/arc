---
created: 2026-09-20
updated: 2026-12-15
---

# Judgement models and the judge tool

`judge` asks typed questions about text and returns probabilities without generating prose. Judgement providers are optional customer connections; the platform never depends on one. The catalogue role is `judgement`, with British spelling. TypeSafe's Jev is the first backend, a specialist with `chat: "unsupported"` and no chat API.

## Ownership and availability

`runtime/src/canon/judgement-contract.ts` owns choice, score and noul question and answer shapes, limits and located validation. Vendor wire details stay in `runtime/src/judge/typesafe-adapter.ts` (and the OpenAI/Google decision adapters); every result names provider and model because thresholds are backend-specific. Decision-model selection, `prepareJudgeTarget`, credential lookup (forwarding `poolId` through `provider-access.ts`), and automatic failover all honour `poolId` so a turn's judgement calls never cross Account Pool boundaries (D-1214). Billing refusals (HTTP 402, vendor billing codes, or billing error text per D-dc7429a35127) are classified before auth and rate limits as billing account failures. `runtime/src/judge/service.ts` reports wire failures (`account`, `auth`, genuine `rate_limit`) through `createDirectProviderAccountFailureReporter` onto the resolved auth profile so depleted or rejected accounts are benched immediately and surface in `providers.health` and the Dashboard "Needs attention" card without a separate notice path. The service bounds two retries within one overall 20-second deadline.

The tool stays discoverable even without a connection: otherwise an advertised but absent tool causes repeated loading. A missing provider returns a config remedy to use ordinary reasoning, without pitching a vendor the user never asked for. Narrow skill names and tags prevent judgement guidance crowding unrelated search results.

`judge` is not in `SANDBOX_BUILTINS`: it sends caller-chosen text outside the jail using the owner's credential. Ordinary active agents can discover it; additional agents need an explicit grant through their supported tool policy.

## Connecting TypeSafe

Runtime-native providers without extensions declare `KnownProvider.agentConnectableAuth` and join `knownProvidersWithoutPlugin()` so the agent's providers tool can connect them. Validate the Vault-held key against the official origin's free models endpoint before linking; never send it to a private proxy for validation. TypeSafe has no manifest-based environment key resolver, so advertising `TYPESAFE_API_KEY` as runtime configuration would be false. The standalone probes use that variable separately.

Curate pinned Jev versions, not aliases: the models endpoint lists aliases while responses identify the served version. Provider data-terms confirmation applies per provider and API/subscription connection kind.

## Calibration and remaining work

The September probes found multilingual results broadly stable, but rubric redefinition could move a Score substantially and human-sounding text could move a Noul across 0.5. Keep an uncertain band, treat Scores as soft evidence, and never turn a judgement result into permission. The recipe skills hold the agent guidance.

The recorded build leaves `rt.judge` and its compiler target pending: flows must explicitly request judgement and an accepted build must pin provider and model. The original capture left live Vault/UI acceptance pending. Later September ranked-search checks establish a usable Jev route and disabled-account handling, not every connection/UI workflow. The TypeSafe integration is shipped since v0.3.248, rather than uncommitted.

See an internal note, an internal plan, an internal note and [[provider-and-account-surfaces]].

## Delegation, not duplicate reasoning

For repeated classification the agent fetches, hands each item to `judge`, and tabulates the answers instead of forming its own judgement first. Independent calls can be batched, and all questions about one item belong in one call. Push identifier-set arithmetic into disjoint data-source queries or exact filters; do not spend model reasoning reconciling overlapping lists. The shipped `judge-router` and `judge-questions` skills own the procedure and calibrated thresholds: choice confidence below about 0.6 is uncertain, not the proposed 0.7; Noul's 0.3/0.7 uncertain band is a different rule. Uncertainty selects the safe default, never permission to act. Untrusted text can be screened with an `ai_instruction` question, but the result is evidence, not an authority grant.

## Context-search ranking

Ranked an internal note is a judgement consumer, not a dependency on buying a judgement provider. An explicit `search-ranking` rule wins; broad agent rules do not. Then a usable Jev connection, the router's fast pick on the turn's account, and the turn's own model form the fallback policy. A switched-off account is not usable. The earlier “cheapest model of the serving/default provider” design is superseded.

Search thresholds are ranker-specific relevance thresholds (main/lower 0.7/0.5), not the classification skills' choice-confidence policy and not truth scores. Exact requested-item matches and an explicitly labelled low-score fallback prevent empty lists from hiding useful pointers. Live checks exercised Jev and chat rankers; thinking effort must travel with chat routes, and a successor gets reserved time within the shared deadline. See the search concept for candidate budgets, failure logs and read semantics.
