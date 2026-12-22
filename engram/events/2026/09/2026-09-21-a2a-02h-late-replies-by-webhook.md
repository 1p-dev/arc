> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A: late replies come back by webhook poke, and what two instances taught about it (2026-09-21, lane 02h)

Lane `{02h}` of the A2A sharing round, successor of `{02g}`. Branch `lane/a2a-02c`. Operator ruling of the same day: a reply that takes an hour must still arrive, by the webhook system the product already has, not by timers or chasing.

## The shape, in one paragraph

The importer mints one address per conversation (128 random bits in the path) as a SUBSCRIPTION in the webhook system's in-process callback table (`flowdown/ingress/subscriptions.ts` plus `subscription-consumers.ts`, the phone lines' pattern), with ONE static callback id armed at boot (`a2a/conversation/reply-poke.ts`). The URL rides every send in A2A's standard `configuration.taskPushNotificationConfig.url`; the paired card says `pushNotifications: true`, the open card does not. The host keeps the latest URL on the hosted conversation (`a2a_contexts.reply_poke_url`, schema 51) only if its origin is byte-equal to the grant's `returnOrigin`. When a stream on a hosted conversation ends and the conversation still has an unfinished task, one detached in-memory watcher per conversation stays on the same reply source until the chat's turn settles (at most a day), then POSTs `{}` through `a2a/outbound-fetch.ts` with no private-network opening (`a2a/transport/late-reply-watch.ts`). The importer ignores the body and pulls through `reconcileA2aExchange`, so the reply reaches the agent through the one centralised session-input helper like any other peer message.

## Do NOT mint a row in the gateway's endpoint registry for an in-process consumer

`infra/webhook-endpoints.ts` lists a `consumer` kind that nothing serves, and the gateway's hooks stage claims any name that registry knows BEFORE the plugin route sees it, then answers 400 or 401. A registry row therefore SHADOWS a subscription of the same name. The subscription table is the working home. Rows are durable and callbacks are in memory, so a callback that is not re-armed at boot fails silently (the route answers 500 and one warn is logged): one static callback id for all conversations avoids a per-row re-arm.

## The guard is one passive field, and revocation needs no write

`a2aRepliesAllowedUntil` on `SessionEntry`, owned by `a2a/conversation/reply-window.ts`. Nothing fires at expiry; it is compared only when a poke arrives. A send EXTENDS it to a day (never shortens), the teammate tool's `wait` for a remote `agentId` SETS it (`hours` 0 to 168, zero closes, returns at once), Stop closes it inside `cancelA2aDirectChatTurns`, which both stop doors already call. Revocation and a deleted chat write nothing: the poke is checked against the conversation ROW, which every revocation door already ends through `store/grants.ts`. The subscription row is then litter, removed by owner tag on its first poke and at boot. Putting the revoke call in the store would have needed the store to import the webhook tables, a cycle through `service.ts`.

`wait` was NOT on the `teammate` tool. Only the deprecated `agent_chat` wrapper exposed it, and the runtime's local wait BLOCKS. `teammate` now offers `wait` for a remote agent only and refuses a local target in words.

## Whether a stream ended unfinished is read off the store, so the shared reply stream was not edited

`transport/reply-stream.ts` is shared with the open (public link) handler. `settle` awaits `recordA2aTaskState` before it yields the terminal frame, so the handler's `finally` can ask the store whether the conversation still has a non-terminal task. No hook, no edit, and an open stream cannot be affected.

## The watcher must be per CONVERSATION and start on ANY unfinished task, or "the next send collects it" is false

A host restart loses the in-memory watcher. The tempting sentence "the importer's next send collects the reply" is false if the watcher is keyed on the task whose stream just ended: the next send reads from its OWN mark and the old task is never asked after. Keyed on the conversation and started whenever any task on it is unfinished, the next send's stream ends, a watcher starts, the chat settles, the poke fires, and the pull takes the newest unfinished exchanges. Observed between two instances: a pull that overlapped a new turn ended unfinished, the watcher poked again at settle, and the importer's dedupe on the host's entry ids kept every row to exactly once.

## A test deadline under the start grace can never settle a finished turn

`watchA2aConversationReplies` settles a chat that never showed a turn in flight only after `A2A_REPLY_WATCH_START_GRACE_MS` (30 s). A resubscribe to a turn that has ALREADY finished therefore completes 30 s after it starts. A lowered test deadline below 30 s makes every such pull end by deadline instead, unfinished, for ever. The journey uses 40 s.

## Two-instance test mode is one owner, and the harness provider alone is not it

`a2a/two-instance-test-mode.ts` `isA2aTwoInstanceTestMode()`: true only when the test harness provider is active AND `PLAYER_ONE_A2A_TEST_REPLY_WATCH_DEADLINE_MS` is set (its value is the lowered watch deadline). A development host runs with the harness provider on, so that alone must open nothing. The watch deadline and the poke's loopback opening both ask this function; the removal pass folds the other loopback openings under it.

## A slow harness answer longer than a minute

One harness step's `delayMs` is capped at 60 s. A single provider request can still last minutes: `{ type: "text", delayMs: 55_000, chunkDelayMs: 40_000, chunks: 4 }` is 175 s. The provider first-content timeout is 180 s, so keep `delayMs` under that.

## Instruments that were wrong, each found by a run

1. A control timed from the moment the coordinator was ASKED. On a cold instance the coordinator's first turn took four minutes, so the control fired before the message had left. Wait for a FACT the instance states (`evt=a2a_exchange_reconciled context=<key> state=unknown`), not a time.
2. `evt=a2a_reply_poke_pulled` is written when the pull ENDS, about 30 s after the rows land. Read for it after the task is `completed`.
3. A presence check on a spawned gateway's log is sound (subsystem logging is on in a real process); the same check under vitest is not.

## A just-booted gateway holds its event loop for minutes (finding, not fixed here)

Run 2 of `test/a2a/late-reply-poke.e2e.test.ts`: the host poked the freshly booted importer at 11:09:08Z, 11:09:23Z and 11:10:03Z, each a 10 s POST, all three `AbortError`. The importer served all three at once at 11:11:59Z. Its event loop was therefore unavailable to an inbound HTTP request for at least 171 s after it had answered `/healthz` and completed a pairing. The poke's retry spacing was widened to 0 s, 30 s and 5 min because of it, and it is the evidence for keeping a boot-time pull on the importer.

## Current retrieval

- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
