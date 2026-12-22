---
created: 2026-07-16
updated: 2026-09-30
---

# Chat Composer Drafts

Chat composer drafts persist unsent input in browser storage so a half-written prompt survives navigation, reload and remount. The store and the identity/partitioning rules live in `ui/src/lib/composer-drafts.ts` and are shared by both existing chats and blank new-chat routes. This concept also captures the sibling navigation and header work that shipped in the same 2026-07-14 session, because it shares the composer surface and the same verification pass. Full verbatim detail is in an internal note (the `chat drafts sidebar and header activity` section).

It also owns the composer's outgoing queue, including the session-settings turn boundary added on 2026-07-19. Full verbatim detail for that is in an internal note (the `chat session settings queue boundaries` section).

## Draft store

- Draft records carry a version, the draft text and an update time, so the shape can evolve without silently mis-reading old records.
- Records expire after two days. Each write prunes expired records, so the store self-cleans on use rather than needing a separate sweep.
- Legacy plain-text records (the old format, a bare string under the key) are migrated onto the same versioned lifecycle on read, so historical drafts are not lost and then expire normally.
- Storage is best-effort. When browser storage is unavailable the composer keeps working and simply does not persist, rather than throwing.

## Draft identity and partitioning

Draft identity is the storage key, and it is deliberately partitioned so unrelated composers cannot overwrite one another.

- **Existing chats** key their draft off the stable session key. That key is durable for the life of the conversation, so its draft identity is stable across reloads.
- **Blank new-chat routes** key their draft off the canonical agent route plus the selected project. Drafts for `/chat`, for another agent, and for the same route under another project therefore live in separate slots and cannot clobber each other.
- `AgentRuntimeProvider` carries a separate logical draft ID because a blank chat's generated runtime session key is temporary. Using that ephemeral key directly would mint a fresh draft slot on every mount and lose the draft.
- `Index.tsx` derives the URL-and-project-aware ID and threads it through `ChatArtifactWorkspace` down to the composer, so the same partitioning rule is applied from one place.

## Save timing and lifecycle

- The composer subscribes to the draft text in a leaf component, so keystrokes do not re-render the full control surface (model picker, effort, attachments). See the composer-controls reveal grouping in [[chat-rendering-and-audio]] for why that control group is kept stable.
- Saves are debounced: one second after input pauses, and at least once every five seconds during continuous typing so a long uninterrupted burst is not left entirely unsaved.
- Paste follows the same text-change path, so pasted content is captured by the same debounce rather than a separate handler.
- Navigating away flushes the latest unsaved value, so the most recent keystrokes survive a route change even inside the debounce window.
- Sending or queueing a prompt deliberately removes the draft. An already-sent prompt must not be restored into the composer on return.

## Blur is not desktop send

`handleComposerBlur` is reserved for the phone keyboard-dismiss path. A coarse primary pointer does not prove a phone: touchscreen laptops can also expose a fine pointer, so `hasVirtualKeyboard()` additionally requires no `any-pointer: fine`. Losing focus for the whole page never sends. A voice note carries attachments only, never half-typed draft text. Phone keyboard-dismiss sending remains implemented but awaiting an operator decision; do not silently generalise it to desktop or call the phone policy settled.

## Session-settings queue boundary

Operator decision (2026-07-19): the active turn must keep the model and settings it started with. Every live-chat model, effort or fast-mode change must appear as one visible queue item, including while the chat is idle. That item describes the next turn and must take effect before its message starts.

Superseded 2026-07-19: the message queue and the model selector previously used separate paths. Messages could be steered into an active run through `chat.send` while the selector independently called `sessions.patch`. The running turn correctly kept its frozen model, but a later queued message could overtake the setting change and be delivered into that old-model run, which made the selector look as if it were ignoring model changes.

The browser queue in `ui/src/hooks/useChatSync.ts` now holds a discriminated union: `PendingSend` (`kind: "message"`) alongside `PendingSessionSettingsChange` (`kind: "session-settings"`, carrying an open `patch` bag). The panel-facing shape is `QueuedChatMessagePreview`. Transient `status` is `"delivering"` for a message steered into the running turn and `"applying"` while `sessions.patch` is in flight.

- **Hard FIFO boundary.** `steerSendMidRun` takes the first not-yet-delivering item for the session and returns unless it is a message, so mid-run steering stops dead at a control instead of reaching past it.
- **A lone control stays visible.** `pumpSendQueue` returns without applying when no message for that session sits behind the control, so the chosen next-turn model stays explicit while the chat is idle.
- **One row per session queue.** `upsertSessionSettingsControl` merges later patches onto the existing control, keeps its id, and re-inserts it immediately before the first item that has not entered the active turn, so the row always describes the next turn.
- **In-flight replacement.** If the row's patch no longer matches the one that was applied when `applyQueuedSessionSettings` resolves (compared by `sameSessionSettingsPatch`), the same row stays, its `status` clears, and the pump re-applies its newest value before the waiting message is released.
- **Failure pauses rather than proceeds.** A failed patch clears `status` and calls `setQueuePaused(true)`, leaving the boundary queued so later messages cannot run under the wrong settings.
- **Controls are barriers for direct manipulation too.** `moveQueuedMessage` refuses a drag whose span contains a control; `removeQueuedMessage`, `startEditingQueued`, `updateQueuedMessage` and `sendNowFromQueue` ignore non-message items; and `clearQueuedMessages` keeps delivering rows and settings controls, so the trash action never silently cancels a picker change.

Wiring: `ui/src/contexts/ChatModelContext.tsx` `queueOrApplyLivePatch` tries `sessionSettingsQueueRef.current?.(patch)` first and only falls back to the direct `queueLivePatch` tail when nothing is wired. `AgentRuntimeProvider` reaches that ref through `useChatModelSessionSettingsQueueRef()`, publishes `useChatSync`'s `enqueueSessionSettingsChange` into it, and sets it to `null` in read-only mode. `selectModel`, `selectEffort` and `selectFast` all route through `queueOrApplyLivePatch` once a chat has started and a session key exists. New chats are unchanged: the first `agent` request still carries `sessionOverrides`, so no `/model` command turn fires up front. No gateway protocol or server change was required; the control applies through the same `sessions.patch` path.

This supersedes the "clicking a row applies immediately" wording in [[model-selector-ui]] for live chats. Immediate application now only describes a chat that has not started.

### Settings row presentation

In `ui/src/components/assistant-ui/thread/queued-messages.tsx` the settings row is immutable. `describeSessionSettingsPatch` renders `Model: <id>` (or `Model: routed default` when the patch clears the model), `Effort: <level>` and `Fast mode: on|off`, joined with a middle dot, falling back to `Update chat settings`. The state column reads `Applying…` while the patch is in flight, `After this turn` while a run is active, and `Next turn` otherwise. The drag grip is replaced by a `Settings2` icon titled `Applies at the next turn boundary`, and the edit/remove buttons are replaced by empty `aria-hidden` cells so the grid stays aligned with message rows.

### Queue and composer share one frame

In `ui/src/components/assistant-ui/thread/composer.tsx`, when the composer is not `flat` and `queuedCount > 0`, an outer wrapper owns the border, hover state and `focus-within` halo (`rounded-t-2xl rounded-b-[40px]`), `ComposerPrimitive.Root` drops to `rounded-none border-0 shadow-none`, and `QueuedMessagesPanel` receives `insideComposerFrame` so it keeps only a light `border-b border-border/50` divider instead of its own `rounded-t-2xl` outer border. With an empty queue the composer restores its standalone `rounded-[40px]` pill frame. Flat mobile and embedded composers keep the top-border-only treatment. `queuedCount` counts settings rows too, so a lone control is enough to form the shared frame.

### Queue storage

The queue persists to `player-one:chat-queue:<sessionKey>` in localStorage (the old `agency-agent:chat-queue:` prefix is still read as a legacy key, `runtime/src/canon/legacy-names.ts`) and stays at `QUEUE_STORAGE_VERSION = 1`. The new kind is additive: stored message rows carry `kind` as optional, so legacy rows without it still restore as messages, and a stored control must have a plain-object `patch` to survive validation. `status` is deliberately not persisted, so a control that was mid-apply at reload returns as a plain queued control. The restore effect re-runs `upsertSessionSettingsControl` with an empty patch whenever a control is present, which re-coalesces and re-places it after the reload. Writes are best-effort and a full store keeps the in-memory queue. The wider origin-binding rules for queued sends (`sessionKey` on every item, `rehomePendingToOrigin`, no `status` persistence for idempotent resend) are unchanged by this work.

## Coordinator sidebar reveal-before-navigation

Job detail routes (`/jobs/<jobId>/*`) still auto-collapse the desktop sidebar to its icon rail (route policy and restore state in `useSidebarRailState`; see an internal note). A primary internal-link click from that collapsed rail is now deferred until the width reveal transition completes, with a 180ms fallback for environments that do not emit `transitionend`. This removes the previous simultaneous page-and-sidebar movement, where the sidebar expanded at the same moment the route changed. Modified clicks, downloads and external targets keep their normal browser behaviour. Leaving the job detail scope retains the existing restore-to-prior-state behaviour.

## Jobs view query parameter

The Jobs list reads its active view from `?view=` and writes tab changes back to that query parameter. This makes `/jobs?view=active` a reliable deep-link target for dashboard and header links, rather than an in-page-only tab state that a link cannot address.

## Header resource activity and navigation

The Resources button in the header again carries an active-jobs count. The visible badge reuses the Operator Inbox count's top-right position, a white surface with the number in the fixed navy brand token (`--brand-950`), and the existing rotating automation border. Clicking the badge opens the active Jobs view (`/jobs?view=active`).

- The badge number reads the fixed navy brand token, not `text-primary`. The dark topbar intentionally remaps `--primary` to white, so a `text-primary` number vanished against its white badge background. This is the same topbar-badge token fix recorded in [[chat-rendering-and-audio]].
- Inside the Resources dropdown: Commands opens Active agents, Jobs opens the active Jobs view, and Scheduled tasks opens the schedule page. Command activity is displayed as `active/queued`.
- The running-agent figure behind these surfaces derives from the gateway's in-memory `chatAbortControllers` map via `system.resources.status`, the same authority as the Active agents page, not the restart-diagnostic journal. See the `active agents page` session in an internal note.

## Avatar arrival freshness

The avatar-pop freshness guard is 750ms rather than five seconds. This covers the initial 350ms arrival animation while expiring before later tool-call updates can remount the same turn and replay the bounce. The wider message-group identity and entrance-motion story (latching entrance decisions at mount, deriving stable group IDs, the shared 750ms window) is owned by [[chat-rendering-and-audio]]; this doc records only that the composer/avatar surface shares that short window.

## Test gotcha

The resource-navigation test must click a row while the panel is still open. Toggling the trigger immediately before querying closes the panel first and produces a false test failure.

## Verification

Focused coverage pins draft partitioning, expiry, legacy migration and save timing; sidebar reveal-before-navigation; header badge appearance and routes; matching notification-count placement; short avatar freshness; and dashboard links with compact command counts. UI ESLint and TypeScript checking are part of the verification pass.

Queue-boundary coverage lives in `ui/src/test/useChatSync.test.tsx` and `ui/src/test/chat-model-voice-first.test.tsx`, run together as `pnpm exec vitest run src/test/useChatSync.test.tsx src/test/chat-model-voice-first.test.tsx` (73 tests passing on 2026-07-19): idle visibility, single-row coalescing, placement ahead of waiting messages, in-flight replacement, control ordering, model-selector integration and localStorage restoration. `pnpm typecheck` passes in `ui/`. Targeted ESLint on the composer change is clean; the pre-existing `react-refresh/only-export-components` warning stays on `queued-messages.tsx` because that module exports `useQueueComposerDraft` alongside the `QueuedMessagesPanel` component.

## Related

- [[chat-rendering-and-audio]] -- composer-controls reveal grouping, message-group entrance motion and the shared 750ms arrival window, and the topbar navy-badge token.
- an internal note -- `useSidebarRailState`, the job-detail auto-collapse rail and the header search/resource surfaces.
- [[ui-dashboard-layout]] -- dashboard cards that deep-link into Active agents / Active Automations.
- [[model-selector-ui]] -- `ModelMenuPopover` and `ChatModelContext`, the surfaces whose live-chat writes now go through the queue boundary.
- [[model-effort-settings]] -- what `sessions.patch` does with `thinkingLevel` and `fastMode` once the boundary releases the patch.

## History

- 2026-07-16: Created from the 2026-07-14 `chat drafts sidebar and header activity` session. Recorded the unified `composer-drafts.ts` store (versioned records, two-day expiry, legacy migration, best-effort storage), session-key vs route-plus-project draft identity partitioning with the `AgentRuntimeProvider`/`Index.tsx`/`ChatArtifactWorkspace` threading, leaf-component save timing (1s pause debounce, 5s continuous cap, flush-on-navigate, remove-on-send), sidebar reveal-before-navigation with the 180ms `transitionend` fallback, the `/jobs?view=` deep-link parameter, the header Resources active-jobs badge and dropdown routes, and the 750ms avatar freshness window. Cross-linked the avatar/badge overlap to [[chat-rendering-and-audio]]. Full verbatim detail in an internal note.
- 2026-07-16: Corrected two points. The header badge is described as carrying the fixed navy brand token (`--brand-950`) directly, rather than the inbox note's "primary-colour text", which contradicted the token rationale immediately below it; `SystemResourcesChip.tsx` renders `bg-white ... text-[hsl(var(--brand-950))]`, so the note's wording was stale. Softened the [[ui-dashboard-layout]] link text: that doc records Live work and attention cards opening the matching item, otherwise the Active Automations view, and does not cover an active Jobs deep-link.
- 2026-07-24: Folded in the 2026-07-19 `chat session settings queue boundaries` session. Recorded the operator decision (the active turn keeps its starting settings; every live-chat change is one visible queue item that describes the next turn), the retired split path where `chat.send` steering could overtake an independent `sessions.patch`, and the typed `session-settings` control that replaced it: hard FIFO stop in `steerSendMidRun`, lone-control visibility in `pumpSendQueue`, one coalesced row per session via `upsertSessionSettingsControl`, `sameSessionSettingsPatch` in-flight replacement, pause-on-failed-patch, and the drag/clear/edit barriers. Added the `describeSessionSettingsPatch` summary format with the `Applying…` / `After this turn` / `Next turn` states, the shared queue-and-composer frame, and the additive version-1 localStorage schema. Noted that this supersedes the "applies immediately" wording in [[model-selector-ui]] for live chats. Full verbatim detail in an internal note.
