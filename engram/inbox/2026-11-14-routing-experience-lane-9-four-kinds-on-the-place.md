---
date: 2026-11-14
kind: decision
tags: [routing, routable, account-place, kind-resolver, provider-access, judgement, decision-models, helper-model, web-search, embeddings, memory-search, live-voice, voice-session-start, routing-experience, 4.0.29]
topic: Routing experience lane 9: decisions, web search, memory search and live calls read the account's place for their kind
---

# The routing experience, lane 9: the four kinds left on the stored place (2026-11-14)

Frank's rule (14 Nov): "any other part of the automatic system cannot use non-routable models by its own choice". Lane 3 (`engram/inbox/2026-11-14-routing-experience-lane-3-kinds-on-the-resolver.md`) put every kind but four on the stored place and deferred judgement, web search, embeddings and live voice to 4.0.30; this lane brought them into 4.0.29.

## The pattern, the same for all four

- **The order** hands the kind resolver `accountReason: kindAccountReason({ kind, ... })`, lane 3's one helper. A provider whose every key is kept out of the kind is in the lower list (`decidedBy: "account"`, `drop: "account_not_routable"`), so it is never a candidate. A model the operator allowed ("always") is lifted above the account, as for every other kind.
- **The call** asks the provider access seam with a `ProviderAccessUse`: `{ kind, automatic: true }` for a row the list chose by itself, `{ kind, onPurpose: true }` for a model or provider named on purpose or a row the operator allowed (`decidedBy === "allowed"`). With `automatic`, the seam passes over kept-out keys and refuses `kept-out` when only they could serve; with `onPurpose`, a kept-out key serves only when no other key of the provider can.
- **The page's checks stay kind-less** (the judge's `blockedBy`, live voice's `connected`, web search's `providerBlock`): they say whether the connection serves, and the account level is the resolver's. So a provider whose routable key is cooling, beside a kept-out key, stays a candidate and the call is refused `kept-out` at the seam. That costs availability, never a bill: decisions fall back to the next row (`JudgementError("account")` is in `FALLS_BACK`), web search fails over with a notice, auto embeddings move to the next row, and a live call fails its start.

## Per kind

- **Decisions** (`judge/service.ts`). `JudgeServiceDeps.accountReason` (production: `kindAccountReason({ kind: "judgement", agentDir })`); `account(provider, use)` and `resolveApiKey(provider, profileId, use)` take the use, and the key is read for the account `account` chose (`preferredProfile`). `accountUse` is on purpose for a pin or an allowed model. **Helper jobs pin the list's own pick**, so a pin is not always on purpose: `JudgeParams.automatic` marks it, and `judgementPin(choice)` in `agents/routing/helper-model.ts` gives `{ model, automatic: choice.step === "judgement" }` (a rule's pin is the operator's, on purpose). The search ranker, hydrate, team placement and the browser's locate, read, expect and goal spread it into `judge()`. Auto and an unpinned `decide` are unpinned, so automatic; `decide` with a model and the Test button (`probe.ts`) are on purpose.
- **Web search** (`web-search/`). `webSearchKindOrder` and `webSearchCandidates` take an optional `authStore`. `resolveWebToolConnection` takes `use`; `withFailover`'s candidates carry `onPurpose` (the call named the provider, or the row is allowed).
- **Memory search** (`memory/`). `embeddingKindOrder` takes an optional `authStore`. `createRemoteEmbeddingOnConnection(id, options, use)` needs the use: `auto` asks for each row as automatic (allowed rows on purpose); a named provider (an index's own meta via `embedding-target.ts`, an agent's own choice, a confirmed `rebuildOnModel`, the Test button) asks on purpose, so an index that exists keeps following its meta and moves to the provider's routable key when there is one (`decideModelMove` reads that as `adopt-key`). `decideModelMove`, `rebuildOnModel` and lane 5's gate (`providers-embedding-gate.ts`) are unchanged: the gate's `blockOfWithPlaces` still gives the "after the switch" view, and the order's own account level reads the live store, so before the write the two compose and after it they agree.
- **Live calls** (`voice/`, `gateway/server-methods/voice.ts`). `liveVoiceKindOrder` takes an optional `authStore`; `liveVoiceRowAllowed(order, provider)`. `voice.session.start`'s `inferVoiceProvider` says whether the list chose the provider (`automatic`); a direction is automatic only when nothing named it (request provider or credential id, the agent's own voice, fast voice, a reconnect). `liveCallUse(automatic)` in `voice/connection.ts` is the one helper; `resolveVoiceCallConnections` takes `sttUse` and `ttsUse`, and one account serves both directions only when both were chosen alike. The tunnel's `control.start` passes `liveCallUse(false)`: its providers were fixed when the call started. The reader scan in `voice.live-voice-provider.test.ts` still finds only `voice.ts` and `model-purposes.ts` reading the list.

## Learned

- **An ElevenLabs key cannot be kept out of live calls.** The canon says an account serves `live-voice` only when its provider's catalogue file has a `realtime` block (`curatedProviderRoutingKinds`, `catalog/provider-offers.ts`), and ElevenLabs has none: its live calls run on streaming transcription and speech. So `providerRoutability` ignores an ElevenLabs key for live calls, the Used for panel offers no Live calls switch for it, and a list-chosen call on ElevenLabs bills that key whatever its other places say. Changing it touches the canon, the 4.0.29 upgrade's places and the UI parity tests: lane 1's or 8b's call.
- **`placeKindRows` (test-utils/kind-lists.ts) also allows every row it places**, and resets every switch before each case. A test that places a row is testing an allowed row, which is on purpose.
- The judge's `no-provider-ids.guard.test.ts` reads only non-test files, so a test may name a catalogue provider. The tests here pick the provider whose key serves the kind from the catalogue (`kindsServedByAccount`), so a fixture id (which serves only chat and making images) is never kept out by its place.
- oxlint's `unbound-method` fires on `expect(adapter.judge)` when `judge` is an interface method: keep the `vi.fn` in a property of an inferred object (`satisfies JudgementAdapter`).

## Left

- The Tavily and Firecrawl tools (`extensions/tavily`, `extensions/firecrawl`) and web fetch's Firecrawl step call `resolveWebToolConnection` without a use: they are named tools, on purpose, but they do not prefer a routable key.
- `readAgentVoicePlan` resolves an ElevenLabs connection with no kind (a read-only plan check, not a billed use).
- A confirmed rebuild names its model on purpose, so if the target's routable key cools mid-rebuild it may build on a kept-out key of the same provider. Operator-confirmed; left.
- `embeddingWanted` and `listEmbeddingIndexes` read the default store, the auto build the agent's own; they differ only for an agent with keys of its own.
