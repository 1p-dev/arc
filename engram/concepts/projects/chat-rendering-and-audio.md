---
created: 2026-05-16
updated: 2026-09-30
---
# Chat Rendering And Audio

Chat rendering has a few recurring performance and correctness traps around client-injected metadata, signed media URLs, and streamed content.

## Stream delivery and helper visibility

Assistant/reasoning events coalesce per run with a leading edge, 150 ms window and trailing flush before tool/lifecycle boundaries. Flush both the runner and client-linked frame ids. A stream change is also a boundary, so thinking cannot overwrite held reply text. Text still broadcasts globally: restricting it to watching tabs was explicitly held.

UI reveal is time-based: the gentle 180 chars/s rate plus backlog catch-up over 300 ms, with elapsed frames clamped to 100 ms. The old fixed three characters per frame fell behind fast replies and jumped at completion.

The composer strip requests all helpers with a bounded limit, including old ones. Test a day-old helper across the UI/gateway seam: fresh spawns cannot expose a mismatched default time window. A selected helper's sidebar level retains its siblings; deep levels still have a recorded ten-helper reveal cap.

## Error And Tool UI

- Error bubbles should snapshot run-attributed metadata at send time, including the model that produced the failed turn.
- Client-injected ephemera should clear on the next turn but may need a short sticky window so the user can see what happened.
- Tool-call display labels are title-cased after lookup, not by hand-coded raw names.

## Audio Replies

- `audio_say` is the webchat inline-audio tool. `oc_tts` remains the lower-level TTS path and should not be presented as the webchat answer tool.
- `audio-respond` is the skill that tells the agent when to use inline audio. It, the `audio_say` tool description, the tool result hint, and the webchat channel skill all now describe one contract, as do the Speak back mode entry and standing context in `runtime/src/voice/conversation-modes.ts`: wait for the tool, never predict or paste audio HTML, and write reply text only for what the agent adds, because the chat shows the spoken words itself (#78). The skill also explains the compact speaker and disclosure UI the operator sees.
- Every `audio_say` clip gets the compact player and is autoplay-eligible, whatever its length (#77, operator ruling 2026-10-28). Do not restore a size or duration switch to the full file viewer.
- The words a call spoke (its `text` argument) render in the voice quote a live call's `[[e:say]]` block wears, right after the player: `ui/src/lib/message-converter.ts` emits the say block, and `ui/src/lib/audio-say-quote.ts` turns an older reply's whole-paragraph repeat of those words into the quote in place (#78, operator ruling 2026-10-28). The chat list's preview reads the spoken words from the call when the reply has no text (`runtime/src/voice/audio-say-spoken.ts`).
- Use a shared compact audio widget for generated and received audio messages.
- Keep a persistent DOM cache for audio elements; re-creating audio nodes on every render causes playback instability. The cache attach hook uses `useLayoutEffect` so the cached player is restored before the browser paints rather than leaving an empty control slot for one frame.
- Inline-audio autoplay and transcript rendering are consumers of backend-emitted metadata. A merge can erase the UI consumer without a revert commit, so verify the producer/consumer contract when audio UI regresses. Two specifics have since changed and are detailed below: autoplay is now driven by a transcript-delta state gate rather than timing, and the transcript is the voice quote drawn from the call's `text` argument rather than a rendered caption or title.

The audio work across 2026-07-13/14/15 is captured in the sections that follow; full verbatim detail is in an internal note.

## Audio Reply Ordering And Result Ownership

For both one-off inline replies and standing Speak-back mode, `audio_say` is the first response action, once for those words. The agent decides wording, calls the tool, waits for success, then emits the same wording as normal text. No preamble, title or transcript precedes it. The later September correction removed the per-attempt `claimed`/`already_spoken` guard: `AgentRunContext.speakBackSpoken` suppresses `SPEAK_BACK_STANDING_CONTEXT` after a successful audio result, including across fallback attempts of the same run, with an attempt-local floor only when there is no registered run context. This prevents repeating the standing instruction after every tool result; fresh timestamped filenames had hidden that loop from identical-result guards. Turning Speak Back off mid-run still takes effect next turn; the separate-writer mid-run transcript path was not proved safe. [Guard replacement and evidence](../../events/2026/09/2026-09-24-stall-timeout-stuck-notice-speak-back-flag.md).

- **The successful tool result is the player authority.** Generated voice media is result-owned at the message-conversion boundary. The UI consumes the result's `audioTag` internally and inserts the player immediately after the matching `audio_say` tool-call part, before subsequent reply text. This works even when the model never repeats the tag after the call.
- **Model-predicted audio is removed.** Generated-looking, unverified `<audio>` elements are stripped even when their streamed text arrives just before the `audio_say` call block. Once the call is known, every model-authored audio element in that group is removed, so a pending or failed call cannot create a player or consume the autoplay target. This closed a missing-audio race: the assistant used to write an `<audio>` tag with a predicted `workspace://` path before calling the tool; the browser fetched the not-yet-existing MP3, the persistent-media and signed-URL caches retained the failed attempt, autoplay treated the source as already observed, and the tool result was then dropped as redundant. Repeating with a new filename masked it as an intermittent provider failure.
- **The converter restores the transcript.** It reads the exact spoken wording from the `audio_say` arguments; if equivalent text is not already visible it inserts that wording as normal message text before the player. Punctuation and line-break differences do not create a duplicate transcript. Existing tool-call cards and error results stay intact; the normalisation is limited to assistant groups that actually called `audio_say`.
- **No `data-caption` on new results.** The tool-call argument is the transcript authority. Legacy `data-caption` parsing remains in the Markdown renderer so persisted older messages continue to work.
- For assistant replies the spoken answer renders first at the normal 16px body size, followed by the controls, keeping the answer as primary content and playback as its related action. Operator voice-note layout is unchanged (player first, transcript below).

Coverage lives in `ui/src/test/message-converter.test.ts` (player insertion after the call, caption-free markup, the pre-tool path race, omitted final tag, missing transcript and failed-result shapes).

## Audio Autoplay Gate

Autoplay eligibility comes from chat state, not time. The old approach parsed the generated file's `YYYYMMDDhhmmss` path plus a 2.5s page-load grace period to guess whether a clip was new; that could play historical voice transcripts on open, replay the previous clip after a remount, or suppress a real reply that landed inside the grace window. The filename timestamp parser and the grace period were both removed, so filenames and wall-clock timing no longer participate in correctness.

- `useChatSync` exposes `initialHistoryReady`, set only after the first authoritative history snapshot and the subscription catch-up have both completed. This is separate from `isLoadingHistory`: a seeded session paints immediately but has not yet closed the opening sync race. The first ready snapshot is always a baseline and cannot produce an autoplay target, so loading a chat never plays historical clips.
- Autoplay state is keyed by named group. Each group owns its source signature, its observed-source set and its selected target. When new sources appear after the baseline, only the last one in that group becomes eligible; renders, reconciliation, session changes and reuse of an old source cannot re-arm it.
- The first configured group is `agent-audio`, advanced only by assistant messages. A later operator recording, text row, or system row therefore cannot clear a pending assistant clip before its signed media URL becomes playable; the next assistant message still clears or replaces that group's target normally. This fixed a regression where an operator voice upload arriving after the assistant result was read as an empty source set and cleared the target early.
- Media may opt into another channel with `data-autoplay-group`; unkeyed assistant audio defaults to `agent-audio`. The context supplied to media renderers is a target map keyed by group, so later autoplay categories can reuse the isolation without sharing freshness state.
- The inline media renderer schedules playback only when its stable source equals the selected target. The one-shot coordinator still debounces duplicate mounts, attempts each selected source once, and pauses other audio when playback begins. Manual controls remain available throughout.

The source-selection and state-transition logic lives in `ui/src/lib/chat-audio-autoplay.ts`, with focused coverage in `ui/src/test/chat-audio-autoplay.test.ts` (baseline, operator-audio ordering, independent group updates).

## Compact Audio Player

The assistant player is a single 44px-high row and renders no separate title or caption; the transcript is the voice quote under it (speaker icon, accent bar), and anything the agent adds is ordinary message text (#78).

- Collapsed, it shows a speaker button and a right-pointing disclosure. The speaker plays or pauses the clip and carries a rotating border only while native media events report active playback; the border is static for reduced-motion users.
- Expanded, the native timeline and volume controls replace the speaker in the same row, sliding in from the left, with the disclosure retained at the right edge. A speed button cycles 0.5, 0.75, 1, 1.25, 1.5 and 2 times playback. Playback-speed persistence in browser storage was discussed but not implemented; do not assume the speed survives a reload.
- The expanded controller has a 350px minimum and 416px maximum width. It keeps the compact player's muted background with the browser media panel made transparent, so the two states read as one component. An earlier stacked second layer was rejected for making the widget taller with awkward touching borders.
- **Baseline stability.** Replacing the frame's layout border with an inset ring did not stop a small vertical jump; the 44px box was already stable. The real cause was the baseline of the outer `inline-flex` changing when its first child switched from a button to the native-audio host. Pinning the outer frame with `align-middle` keeps its vertical position stable across expansion.
- Workspace/operator audio keeps its final text-and-controls frame mounted while the signed URL resolves. `CompactAudio` accepts an absent `src` during this phase but does not create an `<audio>` element until the real URL exists, avoiding both layout shift and the old empty-`src` browser reload cycle.
- A proposed move of uploaded operator audio below the user bubble was cancelled before implementation; the operator's final requested adjustment was the 350px expanded minimum width instead.

Coverage: `ui/src/test/markdown-audio-stability.test.tsx` (stable compact frame, Web Audio priming, active-playback state, 350px expanded width, transition, native controls, speed cycling). `tests/agent/audio-respond.test.ts` verifies a real agent calls `audio_say` before visible text and receives a caption-free payload; it needs a deployed gateway with TTS credentials, so local validation is type-only.

## Audio Output Priming

Some systems clipped the first few milliseconds when an idle audio output woke up. Delaying `HTMLMediaElement.play()` did not help: a 300ms delay, briefly raised to two seconds to make the experiment obvious, still clipped the opening. The delay was removed.

The working fix primes browser audio output immediately before media playback. A shared `AudioContext` is resumed, a short silent buffer is played through the destination, and the real cached media element starts as soon as the prime completes. Pending starts are cancellable so a second click cannot produce a late play after the user has paused. The context suspends again after an idle grace period. This applies to both manual speaker clicks and selected autoplay without adding an audible delay. The operator confirmed priming removed the clipped start.

## Voice Mode Precedence

Three mechanisms must stay distinct: conversation-mode precedence decides which speech system owns a turn; typed system-entry keys organise display/history metadata (see an internal note); keyed autoplay state decides which newly rendered browser audio may play.

- **Live voice takes precedence over Speak-back.** Speak-back stays enabled in durable session state during a live voice call but is not active while the call owns speech. The shared `shouldUseSpeakBackMode` decision suppresses the force-loaded `audio-respond` skill and the `audio_say` tool during the call. Standing conversation context tells the model to follow `channel-voice` and not create an inline player, and the `audio-respond` skill carries the same rule so loaded guidance cannot conflict. Ending the call makes Speak-back active again with no further toggle or mode transition, provided it is still enabled for the chat.
- **Model-context pruning by rollup was retired on 2026-08-27.** `modelContextLimit` is display metadata, not a promise that only the newest keyed entry reaches the model. Durable entries remain append-only; change-only emission prevents repetition. The July bounded-model-history account is historical. Explicit duplicate policies, such as outgoing team mirrors, are separate from display rollup; see an internal note.

Detailed records for the sibling mechanisms are in the `2026-07-15-webchat-speak-back-and-auto-submit-modes` and `2026-07-15-keyed-system-entry-model-rollup` sessions (see an internal note).

## Remote Live Voice Transcript Rendering

Fast voice is an external remote live voice call, not the agent speaking. Keep “remote live voice” in agent-facing transcript labels; “live voice” remains available for Player One's own models. Each saved utterance carries `remoteLiveVoice` with `speaker` (`operator` or `voice-model`), `provider`, `model`, `callId` and `spokenAt`; the time string uses the operator's time zone. `runtime/src/voice/remote-live-voice.ts` owns this record shape. Do not infer speaker identity from the persisted assistant role or freeze the September 24 example model ID as the current model selection; see [[voice-pipeline]].

`ui/src/lib/message-converter.ts` preserves the record on the row and its metadata and never merges a remote-live-voice row with either a neighbouring voice-model utterance or the agent's later reply. Each remains a separately timed card. `AssistantMessage.tsx` renders voice-model rows with `resolveProviderFamily(provider).label` and `ProviderLogo`, falling back to provider initials, with no agent-page link. Provider identity is data-driven, not a hardcoded OpenAI label. The old grouping made two external utterances and the agent's post-call response appear as one card under the agent's name. Focused coverage is `ui/src/test/remote-live-voice-chat-rows.test.tsx`.

Utterance order comes from the voice-bot's conversation-item slots, not transcription-completion arrival order: a caller's transcript can arrive after its answer. The recorder fills those slots by item ID and flushes filled slots only from the front; an unfilled caller slot expires after ten seconds. Each line carries its speaking/item-creation `at`; the runtime accepts it when no more than ten minutes old or five seconds ahead, otherwise uses receipt time. Preserve that ordered, timestamped input in rendering rather than gluing adjacent caller text or reconstructing order from asynchronous completion events.

The model-facing copy is a separate runtime concern: `prepareRemoteLiveVoiceMessagesForModel` labels each utterance with its localized time and actual speaker/provider and converts voice-model assistant rows into user-role context before turn validation. This prevents adjacent-user merging from losing speaker fields and joining unlabelled utterances. It does not change the durable/UI speaker identity. A remote call loads `channel-remote-live-voice`, not `channel-voice`; the latter guidance in Voice Mode Precedence describes Player One's own live-voice lane. Runtime/model owners retain call-prime serialization and tools gaps; this rendering contract is not evidence those are complete.

## Streaming Performance

- `gateway.signedUrl()` is not idempotent from React's point of view; repeated signing can churn props.
- `convertToThreadMessages` must preserve stable message object identity where possible.
- Index-based message IDs shift when the visible window slides.
- Markdown rendering should avoid re-running expensive parsing on every streamed chunk.
- Do not declare per-element renderers as inline functions inside the ReactMarkdown `components` object. The inline `audio` renderer made every streamed text chunk create a new React component type, so React tore down and rebuilt the whole inline audio frame even though the source had not changed. It is now a module-scope `MarkdownAudio` component; a regression test appends streamed text after a complete audio tag and asserts both the outer frame and the native audio DOM node keep object identity.
- Assistant-thread scroll should not rely on internal assistant-ui hooks. Drive custom scroll affordances from stable DOM/container state.
- Relative timestamps need a shared time tick such as `useNow`, not per-message timers that create render storms.

## Message Group Identity And Entrance Motion

Streamed assistant cards absorb several transcript rows (tool results, continuation replies, generated players). Keying their React identity off the full merged set remounts the card whenever a row is absorbed. Two sessions hit this from different angles and share the fix: derive identity from prepend- and merge-invariant anchors, and latch entrance animations at mount.

- **Model fallback blinking.** A visible assistant card, its avatar and nearby text blinked as tool rows and system dividers arrived, and fallback text could flash above the model-change divider before dropping below it. Causes: the card ID used every sequence in the merged group, so each absorbed row changed the ID and remounted; the live overlay treated only a real user message as a grouping boundary, so a model-change system row was ignored and fallback text merged into the card above the divider; and the avatar entrance class was recomputed each render, so a later timestamp on a growing group replayed the animation. This was a pure UI reconciliation fix with no gateway deployment.
- **Fix.** Transcript-backed visible groups derive their stable ID from the first sequence, which owns the visual card. The full sequence list stays in metadata and the converter fingerprint, so delete, rewind and fork addressing is preserved and old messages still update in place. System rows now stop live-overlay merging, keeping fallback output below its model-change divider from first paint through durable reconciliation. Avatar and whole-message entrance decisions are latched at mount and share the short 750ms arrival window, so later tool activity cannot replay them.
- **Voice player insertion preserves the live reply.** The same class of remount showed up when `audio_say` completed: every tool update rebuilt the streaming overlay with a fresh `createdAt`, so the reply repeatedly looked newly arrived and re-armed its entrance animation, and assistant text and activity segments used their current visual position as React keys, so inserting the generated player before the prose remounted both subtrees. A streaming reply now keeps its first-arrival timestamp across tool updates; assistant segments use semantic category keys; and generated `audio_say` media has a source-based key that does not consume the prose sequence, so the player can move into its final position without remounting the spoken text or the activity component.
- **Operator avatar double-pop on send.** Typing into a new chat popped the operator avatar, then popped it again about a second later. Two independent causes, both required to fix. First, `UserMessage.tsx` never received the entrance latch that `9459399dd` (2026-07-14) added elsewhere: it still called `avatarPopClass(message.createdAt)` inline in `renderOperatorAvatar`, recomputed every render, and `createdAt` is not stable (the optimistic row carries a client timestamp, the durable transcript row the gateway's), so the class re-added when the durable timestamp landed. Now latched once at mount as `operatorAvatarPopClass = useState(() => avatarPopClass(message.createdAt))`, hoisted above the component's ~fifteen early returns so the hook stays unconditional. Second, the latch alone is insufficient: a `useState` latch survives a re-render but re-initialises on a REMOUNT, and the send did remount because `stableMessageId` (`ui/src/lib/message-converter.ts`) gave the optimistic bubble (`msg-id-client:<uuid>`) and the durable row (`msg-seq-<n>`) different assistant-ui ids, so one card unmounted and another mounted as the send settled, replaying every entrance animation. This mirrors the fix one branch higher for team chat (a live preview and its durable row correlated on the exchange to stop the card remounting); ordinary sends never got it. Fix: `buildOptimisticUserMessage` (`ui/src/hooks/useChatSync.ts`) now stamps `clientId` as well as `messageId` and takes the pending id as its first argument (absorbing three duplicated `preview.messageId = ...` assignments), and `stableMessageId` keys on `clientId` before the transcript seq (`msg-client-<uuid>`), so both halves resolve to one id and the card settles in place. Server-originated rows carry no `clientId` and still key on seq, so channel and agent messages are unaffected; every existing `clientId` consumer in `useChatSync` gates on `seq != null && seq > 0`, and a preview has no seq, so the correlation is safe. No production code parses the `msg-*` id format; only tests do. Landed as `ff60f832d`. Covered by three cases in `ui/src/test/message-converter.test.ts` (id survives the optimistic-to-durable handover, server rows still key on seq, two sends get two ids). The reasoning and tests are solid but the visible double-pop had not been re-confirmed fixed in a browser at write time.
- **Divider motion.** Fresh compaction, model-change and effort-change squiggles get a 300ms transform-only zoom spring. Old history stays still, and reduced-motion users get no animation.
- **Topbar badge token.** The active-jobs badge used `text-primary`, but the dark topbar intentionally remaps `--primary` to white, so the number vanished against its white background. The badge now reads the fixed navy brand token.

### Leading system entries and the first user bubble

The September 25 first-bubble jump was not a route/runtime remount: `useChatRuntimeKey` held the thread stable, but assistant-ui keyed list rows by index. Sidekick entries persisted before the first user turn occupied its old slot and also claimed its `clientMessageId`, forcing the durable bubble to a suffixed ID and replaying entrance motion. Typed system rows now key on transcript sequence, never client ID. `foldSystemTimelineEntries` holds leading entries and attaches them as `timelineBefore` only when the next row is the matching user turn; otherwise they remain standalone in order. `InlineSystemTimeline placement="before"` draws them inside the stable message slot, and entry navigation checks both before/after timelines. Tests `new-chat-first-message-identity.test.tsx` and `system-message-timeline.test.tsx` use the real converter/list and assert DOM identity. Low-frame-rate headless reveal can hide a replacement visible at 60 fps, so a screenshot alone is weak evidence.

### Team-message display

Operator-card Show/Compact/Hide controls first-class team runs only, not their transport or model input. Hosted/helper chats always show their own conversation; legacy inter-session task/system cards are not folded. See an internal note for run boundaries, private card persistence and the distinct September 29 model-history omission of outgoing user-role mirrors.

## Operator HTML Trust Boundary

Ordinary operator messages used to render through the same `MarkdownText` path as assistant replies, and that path enables `rehypeRaw` so trusted assistant `<audio>`, `<video>` and `<iframe>` output can become rich media. Safe HTML typed by an operator therefore became live elements once sent. The composer is a native textarea, so the gap was never in the composer DOM; it was in the shared renderer.

- `MarkdownText` takes an explicit `allowHtml` prop, defaulting to `true`. Assistant rendering keeps `rehypeRaw` plus the existing media sanitisation schema (`[rehypeSanitize, mediaSanitizeSchema]` in `ui/src/components/assistant-ui/thread/markdown.tsx`); operator text passes an empty `rehypePlugins` array, so ReactMarkdown escapes raw HTML by default and tags are displayed literally. Markdown formatting survives on both paths, as does `urlTransform` (`transformMarkdownUrl`) constraining Markdown links.
- **The operator path must omit both rehype plugins.** A rejected intermediate removed `rehypeRaw` but retained `rehypeSanitize`; that stripped the tags and left only their inner text rather than showing the original source.
- `OperatorText` and `operatorTextComponents` in `ui/src/components/assistant-ui/thread/smart-text.tsx` centralise the boundary. `OperatorText` is `SmartText` with `allowHtml={false}`, so marker cards, `[[e:say]]` voice quotes and the `[hangup]` chip still work on operator rows. `UserMessage.tsx` uses them for plain bubbles, file attachments, image attachments, prompt-response additional text and voice transcriptions. Nothing changes about the text stored in the transcript or sent to the model.
- Both memo layers compare `text` and `allowHtml` (`SmartText` and `MarkdownText`), so flipping trust with unchanged text cannot serve a stale tree from either cache.
- The streaming-hide pass for incomplete `<audio>`, `<video>` and `<iframe>` tags (`hideIncompleteHtml`, see Streaming Performance) runs only when `allowHtml` is true; operator text is never rewritten before parsing.

Coverage: `ui/src/test/markdown-html-encoding.test.tsx` (safe tags become literal text; a trust-mode change with identical text bypasses neither memo layer) and `ui/src/test/markdown-audio-stability.test.tsx` (assistant audio HTML still renders and stays mounted). Full verbatim detail is in an internal note.

## Markdown Copy Tooltips And Selection

Inline-code and fenced-code copy controls render their hover label (`Click to copy`) as a real text node inside the selectable chat message. Hiding it with `opacity: 0` only makes it invisible; a normal drag selection across the message still pulls the label into the clipboard. Both tooltip labels now use `select-none` (`user-select: none`): they stay in the DOM for their tooltip role and visual state, but browser-native selection and copy omit them. A headless Chromium drag check reproduced `Before tokenClick to copy after` without the rule and `Before token after` with it. The click-to-copy behaviour and its `Copied!` feedback are unchanged.

## Wide Preview Chat

- Chat beside a wide preview is a squeezed side-rail layout, distinct from
  mobile compact mode. Give it its own flag so desktop, mobile, and side-rail forms do not leak rules into each other.
- Remove gutter-dependent outdents and avatars in the squeezed rail. Negative
  margins that work in a centred thread can clip and create horizontal scroll when the chat column narrows.

## Scroll Position And The Jump-To-Bottom Pill

The thread keeps the reader's place when content arrives, with a pill above the composer to jump to the bottom. Two concerns that must stay separate -- conflating them caused real bugs:

- **The yank.** `ThreadPrimitive.Viewport` force-scrolls to the bottom on `thread.runStart` (prop `scrollToBottomOnRunStart`, default `true`), dragging a reader down when a reply starts. Set it `false`; the library's content-resize pinning still follows the bottom *when already at the bottom*. Run-start scroll off + resize pinning on = "follow when at the bottom, never yank when scrolled up".
- **Show/hide is geometry; the label is NOT.** Visibility is pure geometry: within ~20% of a screen from the bottom counts as following (a tighter slack made a streamed reply that lands just short keep re-triggering). But "New messages" vs "Scroll to end" must not come from geometry or `scrollHeight` growth -- scroll geometry cannot tell content appended BELOW (a reply) from history prepended ABOVE (older messages loading in): both grow `scrollHeight`, and browser scroll-anchoring is not reliable enough to lean on. A `ResizeObserver`-on-content / height-baseline approach was tried and false-positived on history load.
- **Key the "new" flag off a prepend-invariant identity.** The message window is end-anchored, so the last message is always the newest. Track its `createdAt` timestamp while at the bottom; if it changes while scrolled up (a reply appended) OR `isRunning` (a reply streaming into it) -> "New messages", else "Scroll to end"; clear on return to the bottom. Do NOT key off the assistant-ui message id: it falls back to a positional `msg-<index>` for messages without a transcript seq, which shifts when history is prepended (see Streaming Performance) and re-trips the flag. A timestamp cannot be changed by loading older history.
- To animate the pill in AND out (e.g. a bounce), keep it mounted and toggle `scale`/`opacity`/`translate` classes with a springy easing, rather than mount/unmount -- unmounting drops the exit transition.
- Sending a message should pin to bottom across the post-send settling period. The scroll intent needs to survive async message insertion and layout settling, not only the click handler.
- Sending should trigger from the composer send path, not from later message append detection. Jump to the current bottom at send time and let the scroll lock follow the new user bubble and streamed assistant content.
- The active bottom lock should be based on content below the visible chat area, with a generous threshold, and updated from scroll events rather than resize events. Composer or agent-slider growth can shrink the viewport without a scroll event, so re-pin only if the user was already locked before the resize.
- Focus and typing are not send events. They must not pull a scrolled-up reader back to the bottom.
- Hidden synthetic messages still need to count for pagination floors. Fold their transcript seqs into a display-only covered-seq list rather than adding them to message action seqs for delete, rewind, or fork.

## Spawned-Agent Navigation

Spawned agents belong in the chat column as an overhanging transcript affordance anchored above the composer, not a layout reservation: `STRIP_H` is zero and the composer is unchanged. Since 2026-09-13 the strip is a row of overlapping 32px avatars (the jobs-page header stack look) rather than cards: hovering an avatar opens the house-style nub tooltip with name, spawn label, task, status and message count; clicking opens that chat. The parent chat sits first, separated from the children; overflow is a `+N` nub popover. Component: `ui/src/components/chat/AgentSlider.tsx`; tests: `ui/src/test/agent-slider.test.tsx`.

`arrangeStrip(children, now)` ranks active work first, retains eight faces, moves work idle for a day to overflow, and applies a five-minute post-stop separation. It recalculates every five seconds. Its FLIP movement measures `offsetLeft`; visual transforms never affect the next measurement. Pause an arrangement while the strip is hovered or focused, use no transient margins, and disable the motion under reduced motion. The live runtime and the popup timeline share the same group-member model so durations and relative activity do not disagree.

Session-group live update handlers should subscribe once per stable gateway client and call a ref-held handler. Rerender-driven unsubscribe/subscribe churn can miss synchronous event fan-out. Fresh subagents may emit only message updates, not `session_start`, so child detection cannot depend solely on session-start events.

## Loading Readiness And Skeleton Handoffs

Route readiness, data readiness and display-metadata readiness are different signals; do not use one as a proxy for another. One session corrected three first-paint problems on the chat surfaces, landing as three scoped commits (`fix(chat): match new-chat skeleton to landing layout`, `fix(chat): fade composer controls after model resolves`, `fix(chat): separate opened-chat loading state`).

### Revisit transcript seed cache

Revisited chats use a client-side stale-while-revalidate seed cache bounded to four closed sessions and a 120-second TTL. Keys include gateway-client identity and connection URL so a reconnect cannot paint another tenant's same-named session. The authoritative atomic `sessions.messages.open` still runs on every mount and replaces the seed; only mounts whose open completed, or which received fresh pushed rows, may refresh the cache. Empty authoritative tails delete entries, and the stored tail merges server rows with pushed rows so newly started chats are not erased on close.

Seed provenance matters to reveal behavior. A revisit-cache seed pins bottom once and reveals on the next frame; generic `initialMessages` must retain the settle loop because those rows are lossy and churn when the authoritative page lands. The cache alone was visually ineffective while the settle overlay hid first-frame rows for about half a second.

Chat-start `frozenRuntimeKey` release is render-time derived state. Releasing it in an effect creates one commit where destination props run inside the old session runtime, followed by a second remount; an instant seed makes that old-chat blink visible. Do not remove the larger keyed runtime boundary casually: right-panel preview persistence, voice binding, forge/replay latches and artifact hydration rely on mount-per-session resets, and carrying the preview provider across sessions can persist session A's target into session B. Cutting that remount is an epoch-reset refactor with measurement, not a small optimization.

### New-chat landing skeleton

The old fallback was two generic bars mid-page. `NewChatPageSkeleton` now mirrors the landing layout's main regions: three recent-agent cards in the same 795px content column, a fixed-height reservation for the greeting and quote, the mobile quick-action row, a composer shell with the same desktop width/height/rounded geometry, and the desktop example-prompt carousel with three partially visible cards. The greeting and quote have no pulsing placeholder; their space is a blank block, so the loader does not draw attention to copy and the final heading does not shove the composer when it appears. The composer skeleton keeps representative model and effort widths of 132px and 72px on desktop. Mobile reserves the three circular quick actions; desktop reserves the 72px prompt carousel.

### Prompt carousel handoff

The outer landing skeleton can unmount before `ExamplePromptBox` has both its prompt RPC result and a non-zero width from `ResizeObserver`; returning nothing during that interval flashed a blank row at the bottom. The final prompt component now owns the end of the transition: `ExamplePromptCardsSkeleton` is reused inside the real carousel viewport and stays mounted until prompt loading settles, the real cards fade in while the skeleton fades out over 200ms, and the skeleton stays for the same transition when the RPC settles empty before unmounting without rendering buttons. The real viewport stays mounted throughout, because replacing it would detach the observed node, report width zero and recreate the flash. This produces one continuous skeleton-to-content transition rather than an outer skeleton, a blank frame, then the final component.

### Raw model key flash in the composer

The model route and the model display metadata have separate readiness signals. `ChatModelContext.modelReady` means the authoritative model reference has settled; it does not mean the friendly catalogue row has loaded. The full connected-model catalogue is intentionally lazy, so the closed composer trigger resolves one row through the lightweight `models.get` path. On a hard reload the route could be ready while the single-model cache was still empty, and `ModelMenuPopover` fell through to the raw model ID before swapping in the friendly title. `useSingleModelLookup` now exposes both `model` (resolved row or `null`) and `settled` (the lookup for the current provider/model key has finished, including a confirmed unknown model). The lookup is key-aware: when the model changes without remounting the hook it switches to the new key before paint instead of exposing the previous model for one frame, keeping the module-level cache and in-flight dedup. The older `useSingleModel` API wraps the richer lookup. `ModelMenuPopover` waits for both route readiness and metadata settlement; a confirmed unknown model may use the prettified fallback, but an unsettled lookup may not paint a raw identifier. See [[model-selector-ui]].

### Composer controls reveal as one unit

An intermediate implementation put a skeleton inside the model trigger; the operator rejected it because model, effort and attachment belong to one visual control group and loading them independently created another sequence of small replacements. `ComposerModelControlsReveal` now wraps the model picker, effort picker and attachment/paperclip button, keeping its layout footprint but using `visibility` and opacity to hold the controls out of view and interaction while loading. Once `modelReady` is true and the current single-model lookup has settled, the whole group fades in over 200ms; the agent selector stays available independently, and reduced-motion users get the final state without a transition. Keeping the wrapper mounted stops the right-side composer actions shifting as three controls appear.

### Opened chats use a separate loading state

Two independent fallback layers caused the wrong sequence on a hard reload: `Index` rendered `NewChatPageSkeleton` whenever the agent monitor was still loading and no agent was selected, even when the URL already identified a session; and after the runtime mounted, `Thread` waited 300ms and rendered `ChatSkeleton` while history loaded. The route fallback now checks whether the URL is an opened-session path: `ChatPageLoadingState` returns the landing skeleton only for a new-chat route, and an existing session uses `OpenedChatLoadingState`. That state immediately provides an opaque blank chat surface and waits 1,000ms before fading in `PlayerOneLoader`, sized with the same responsive `clamp(3.5rem, 11vw, 6rem)` geometry as the large HTML boot splash. Fast loads show no loading decoration; slow loads use the three-colour brand animation rather than a transcript-shaped skeleton. The delay starts when the session route is first rendered: `Index` retains that timestamp and threads it through `ChatArtifactWorkspace` into `Thread`, which calculates only the remaining delay so mounting the runtime does not restart a second one-second timer. Inside `Thread`, history loading and transcript settling are treated as one continuous pending phase, so the pending boolean stays true when fetched messages replace the empty history state but the hidden transcript has not finished its settle-and-reveal pass. The old `ChatSkeleton`, its 300ms history timer and its separate settle timer were removed. The quiet `No messages yet` state stays gated on authoritative history completion and hidden while a run is active.

### Durable rules

- A whole-page skeleton should describe the final page geometry, but a mounted interactive control should usually reserve its real footprint and reveal the final control rather than swapping through another placeholder.
- A child component must own the final part of a skeleton handoff when it has additional asynchronous prerequisites after its parent fallback unmounts.
- Loading delay should be measured across ownership handoffs, not restarted by each component that briefly owns the surface.
- The new-chat landing and an opened conversation are different states. Never use the landing skeleton as a generic chat-route fallback.
- Staging note: `composer.tsx` carried unrelated concurrent audio work, so the chat change was staged as a narrow index-only patch. Re-indenting an unchanged `currentSessionTokens` prop tripped the repository secret scanner's token heuristic; the guard was not bypassed. Narrowing the staged hunk to the import, lookup and wrapper lines cleared it while preserving unrelated worktree changes.

## Embedded Media

- Chat embeds need containment forced after the embed's own styles load; otherwise an `<iframe>` can escape the chat bubble.
- Synthetic platform messages should use explicit `[[oc:*]]` markers and card renderers. Do not let marker payloads leak into LLM-facing content.
- Secret masking must not rewrite serve-file tokens inside media URLs. If an image or QR preview breaks, check masking before assuming the file server failed.

## Wake Lock

- Use one shared, ref-counted wake-lock manager. Calling native wake lock APIs
  directly from multiple components can orphan sentinels and keep the screen awake forever.
- Native screen wake lock can report success in installed iOS web apps while
  failing to keep the screen awake on affected WebKit versions. Keep the NoSleep-style video fallback for those cases.
- Re-arm wake locks on user gesture and visibility return; fallback video
  playback can fail outside transient activation or pause while backgrounded.

## Related

- an internal note -- typed mode entries, display rollup and the current model-context policy (not the retired bounded-history rule).
- [[model-selector-ui]] -- composer model selector, `useConnectedModels`, and the `models.get` single-model lookup that gates the composer reveal.
- an internal note -- operator voice recording, transcription and the `CompactAudio`/`AudioMessagePart` playback components.
- [[chat-error-handling]] -- error bubble and run-failure UX referenced by Error And Tool UI.
- [[chat-synthetic-message-cards]] -- `UserMessage`/`SmartText` marker cards that share the operator rendering path.
- [[ui-cards-thread-and-mount-stability]] -- assistant-ui keys rows by POSITION over the sliding 50-row window (the thread now draws `ThreadMessageList`, keyed by message id), so "Streaming Performance" and "Message Group Identity" above that treat a remount as an id change predate that finding.

## History

- 2026-05-16: Added model-aware sticky chat error bubbles.
- 2026-05-17: Added inline audio replies, persistent audio cache, render-scope fixes, streaming HTML hiding for swap tags, and tool-label title casing.
- 2026-05-22: Added synthetic platform message marker-card and serve-file-token masking lessons.
- 2026-05-25: Added iframe containment and chat.inject live UI testing lessons.
- 2026-06-01: Added assistant-ui scroll control, live relative timestamps, and inline-audio consumer-contract lessons.
- 2026-06-02: Refined the jump-to-bottom pill -- geometry only gates show/hide; the "New messages" vs "Scroll to end" label keys off the newest message's prepend-invariant `createdAt` (+ `isRunning`), not scroll geometry or the positional message id; animate via always-mounted class toggles.
- 2026-06-09: Added send-scroll pinning lesson for holding bottom through async message/layout settling.
- 2026-06-09: Added squeezed side-rail chat layout rules for wide preview mode.
- 2026-06-10: Added shared ref-counted wake-lock rules and installed-PWA fallback caveat.
- 2026-06-23: Added composer send-scroll, aggressive bottom-lock, hidden-seq pagination, and spawned-agent rail rules.
- 2026-07-16: Folded in the 2026-07-13/14/15 audio and chat-rendering sessions -- the transcript-delta autoplay gate with keyed groups (`chat-audio-autoplay.ts`, `initialHistoryReady`, `data-autoplay-group`), result-owned `audio_say` players with answer-first ordering, the 44px compact player and Web Audio output priming, live-voice precedence over Speak-back with keyed model-context roll-up, stable message-group identity through model fallback and player insertion plus divider motion and the topbar badge token, non-selectable copy tooltips, and the loading-readiness/skeleton-handoff rules. Full verbatim detail in an internal note.
- 2026-07-24: Added the operator HTML trust boundary -- `MarkdownText`'s `allowHtml` prop, `OperatorText`/`operatorTextComponents` in `smart-text.tsx`, and the rule that the operator path omits both `rehypeRaw` and `rehypeSanitize` so tags stay literal. Detail in an internal note.
- 2026-08-08: Added the operator avatar double-pop-on-send lesson to Message Group Identity And Entrance Motion -- the missing `UserMessage` entrance latch (now `operatorAvatarPopClass`) plus the `stableMessageId` `clientId` correlation (`msg-client-<uuid>`) that stops the optimistic-to-durable remount. Landed as `ff60f832d`.

September reconciliation: an internal note.
