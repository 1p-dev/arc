# Triggers and providers

This page explains how a [flow](https://docs.host.example.com/parts/flows/) starts when nobody presses Run. Flows are early access, and triggers are the part still settling: provider artefacts, for one, start on demand rather than being supervised back up after a restart.

One word does two jobs on this tree. An AI provider is a model vendor, described on [Models, providers and routing](../subsystems/models.md). A trigger provider, which this page means throughout, is a configured connection to one outside event source: one bot, one mailbox, one service's webhook endpoint.

Setting one up is a conversation: the `provider-setup` skill walks the assistant through connecting the account, capturing a sample event and asking for approval, calling the runtime methods the pages call. The Flows page is where you see and switch the result.

## The kinds of start

A flow declares its start in the prose of its `## Trigger` section. The parser infers one of five types from the wording (`runtime/src/flowdown/lib/triggerInference.ts`), listed on the [language reference](language.md); the compiler emits machine-readable rows in `manifest.triggerSubscriptions`.

| Type | What starts a run | Who delivers it |
|---|---|---|
| `cron` | a clock slot | the runtime's 30 second ticker |
| `event` (channel) | an inbound message on a channel | the channel adapter, via the `message_received` hook |
| `event` (provider) | an event a trigger provider emits, such as `zendesk.ticket.created` | the provider artefact, via `flow.events.emit` |
| `webhook` | an HTTP POST to `/webhooks/<name>` | the webhook ingress route |
| `poller` | a change a provider found while polling | the provider artefact, as an event |
| `manual` | a person or an agent asking | not a trigger at all |

Manual is the sixth way in and the only one that is not an event: a flow with an `## Entry Point` section is directly callable with typed input through `flow.runs.start` or `flow_runs_start`, and the library's Run latest accepted build button starts it with `triggeredBy.kind = "manual"`.

## Registration happens at acceptance, activation does not

Trigger rows are registered when a build is accepted, not when the file is saved. `flow_build` writes one row per manifest subscription into `flow_trigger_state`, deletes every row the new manifest no longer declares, and holds runtime state there: `active`, `draft`, `disabled` or `unregistered`, with fire count, last run and last error.

Which state a row registers in depends on what it is (`defaultFlowTriggerRegistrationState` in `runtime/src/flowdown/store/trigger-registry.ts`). Schedule and manual rows register active, because a clock has no outside admission to check. Every external ingress row registers disabled until something turns it on.

`flowdown.triggers.setState` refuses with `no_build`, `artifact_missing` or `activation_build_stale` unless a current accepted build matches the source on disk, and with `activation_readiness_required` when external ingress arrives with no readiness report.

That last is the substantive gate. A channel or webhook trigger must carry a report id from `flowdown_check_readiness` at `phase=activation` plus an ingress contract covering the subscription being armed, verified fresh against the current source hash, build id and flow path. The report attests external admission: that the channel account will let this sender through, that the webhook route exists and authenticates. An internal event type has none to attest and is gated by its accepted build instead.

## Trigger providers

A trigger provider is a directory in a workspace: `trigger-providers/<name>/PROVIDER.md`, an optional `provider.mjs`, and samples under `sample-events/`. The runtime walks the workspaces and upserts a row into `flow_providers`. Five kinds are parsed (`runtime/src/flowdown/store/provider-manifest.ts`): `webhook`, `poller`, `cron`, `listener` and `channel-message`; anything else falls back to `poller`.

Providers are `draft`, `active` or `disabled`, and new ones start in draft. A draft provider's events are recorded with `droppedReason: "provider_draft"` and start no run, which is what makes sample capture safe.

`flow.providers.approval` returns checks that each `pass`, `warn` or `block`, and `ready` is true only when nothing blocks. The blocking checks are a plain-English description of at least 40 characters, a declared event type, a runnable artefact for every kind but `webhook`, and a successful dry-run sample. `flow.providers.setState` recomputes the summary on the way to `active` and refuses while anything blocks.

Approval is the operator's: `provider-setup` requires an explicit yes before calling `setState`, and the UI routes the same switch through a review pane.

Channel adapters are the exception. Each enabled channel account is reconciled into `flow_providers` as a `channel-message` row with `managedBy: "channel-adapter"`. Being in the channel configuration in `easy.json` on a fresh install is the approval, and enabling one edits that configuration, not the row.

## From an event to a run

Every path converges on `fireCompiledTrigger` (`runtime/src/flowdown/runtime/trigger-fire.ts`), which refuses more often than it fires:

1. Load the latest accepted build for the workspace and flow name, and check its artefact files are still on disk.
2. Rehydrate the subscription from the current accepted contract, so a stale object cannot revive a removed one, then read its state. Anything but `active` stops here.
3. Compare the current `FLOW.md` source hash with the build's, re-read the build in case acceptance replaced it mid-dispatch, and check the execution project sealed onto it binds.
4. Start the artefact with the trigger declaration and payload as input and `triggeredBy.kind = "trigger"`, recording the run id and the fire on the trigger row.

A failure that no retry can fix until a new build is accepted carries a `code`, and the scheduler stops re-firing on those.

A provider event takes one step first. `flow.events.emit` validates the type against the manifest, strips anything key-shaped from the payload, applies the declared `rateLimit` and records the event before matching it against active subscriptions. Breaching `maxEventsPerMinute` or `maxRunsPerMinute` disables the provider rather than dropping quietly.

## Schedules and inbound messages

`flowCronScheduler` ticks every 30 seconds, asking croner for each active `cron` subscription's next slot strictly after `lastFiredAt` and firing once if that slot has passed: one missed slot per tick, with no replay of a day of downtime. A row croner cannot parse is disabled on the first tick with a `lastError` beginning `unscheduled:`, so a silent skip becomes a visible reason.

Channel triggers ride the `message_received` hook. Each inbound is deduped through a 60 second key, canonicalised so the artefact sees one shape whichever path fired it, then offered to every active `event` subscription, where `channelEventMatches` compares the declared filter on channel, account, chat, message type, sender and text.

A subscription's `handling` says who owns that message. `observe`, the default, runs the flow and leaves the agent its ordinary turn. `handle` claims the message in the `inbound_claim` step, using the same matcher synchronously before dispatch: the flow still starts on the ordinary `message_received` path and runs exactly as it does under `observe`, but no agent turn is made and no per-sender chat is created. Where several subscriptions match and any one of them handles, the message is claimed and the observing flows still run beside it. What becomes of a message no subscription claims is the account's own setting, in [Inbound routing](../subsystems/channels.md#inbound-routing).

## Webhooks

One route serves the `/webhooks/` prefix and looks up three tables in order. The third holds non-flow consumers; a flow uses two:

| Consumer | Stored in | What a POST does | Lifetime |
|---|---|---|---|
| One-shot, per run | `webhook_registrations` | wakes the artefact's open `await({kind:"webhook"})` | first delivery, `expiresAt`, or run end |
| Persistent flow trigger | `flow_trigger_state` | starts a new run of the flow | until the flow is removed or rebuilt |

A one-shot URL is minted inside a running artefact with `rt.webhook.register({expiryMs})`; the 22 character name is the secret and expiry is capped at 24 hours. A persistent one is compiled from the flow's `## Trigger` section and pasted into the outside service. The runtime verifies simple HMAC where a `signingSecretRef` is configured and otherwise delivers raw body and headers unverified, so provider-specific schemes are the artefact's job.

Two switches gate all of it (`runtime/src/flowdown/runtime/capabilities.ts`). `EASY_PUBLIC_URL` must name the externally reachable base URL, or no URL can be minted and `flow.runtime.capabilities` reports `webhooks.available: false` with the reason. `hooks.enabled` must be true in configuration, or nothing answers on the path. The compiler checks both before picking a webhook template.

Player One's persistent agent hooks are a separate feature sharing the path. They are served at `hooks.path`, `/hooks` by default, and on the public `/webhooks` prefix too, which is what tenant ingress routes; names the runtime owns resolve first and anything else falls through untouched. They run an agent turn rather than starting a flow run: see [Scheduling and webhooks](../subsystems/scheduling.md).

## Where triggers appear

Dashboard > Flows (`/manage/flows`) has Library, Runs, Providers and Configs tabs. **Library** (`/manage/flows/library`) is the single management surface: expand a flow for its triggers, each with its last error, a switch calling `setState`, and a Test fire button calling `flowdown.triggers.testFire`. Disable all turns off every active trigger in scope after a confirmation, and disabled flows sit behind a View N disabled toggle. **Providers** (`/manage/flows/providers`) is installation-wide; its activation switch opens a Provider approval pane with each check, a Ready or Blocked badge, the flows this provider can start, and Sample, Start and Stop. **Runs** shows where a fire ended up.

Dashboard > Scheduled (`/cron`) carries a read-only Flow triggers panel: active cron triggers with schedule, next fire, last fire and count, each linking into the library with that flow expanded. Nothing is editable there, on purpose, because discovery is one surface and mutation another. Admin > Webhooks (`/admin/webhooks`) lists the inbound webhook endpoints.

## Related

- [Flowdown overview](README.md)
- [Language reference](language.md)
- [Linter and compiler](compiler.md)
- [Flow tools and runtime methods](tools.md)
- [Scheduling and webhooks](../subsystems/scheduling.md)
- [Channels and communication](../subsystems/channels.md)
- [Flows](https://docs.host.example.com/parts/flows/), the customer page this explains
- [Set up a trigger](https://docs.host.example.com/guides/triggers/), the customer how-to
