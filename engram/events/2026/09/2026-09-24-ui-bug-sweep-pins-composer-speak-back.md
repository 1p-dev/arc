> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# UI bug sweep: pins, the composer's blur send, Speak Back repeats (#766, #761, #756, #748)

Lane `{bugsui}` of the 2026-09-20 round, branch `lane/bugs-ui-0924`, 2026-09-24. Four root causes that are not obvious from the reports, and four reports whose premise was wrong or that need the operator. Full write-up: `.local/orchestration/2026-09-20-a2a-sharing/bugs-review-ui.md` (local).

## #766: a pinned chat vanished, and Unpin later put it INTO Pinned

- Two list methods decide "visible" differently. `sidebar.chats.list` and `session_index.list` both take the standing key-shape hiding (`excludeSessionKeyContains`: `:subagent:`, `:cron:`, `:flowdown:`, internal passthrough), and both LIFT it for an explicit `kinds` ask. The sidebar's default filter ("Chats") IS a kinds ask (`["chat"]`), so the ordinary list shows a chat with such a key when its `chatKind` is `chat` (a top-level `:subagent:` chat today; on 0.3.255 a cron-keyed chat kept as a chat). The pinned query in `useSidebarSessions` sent the hiding with no kinds, so it hid the same chat. Pinned chats are not recent ones (`chat.isPinned = 0` in the list), so a pin removed it from both: it vanished.
- The reversal came from `useChatPinning`: an optimistic pin cleared only when the server's pinned list named the chat, which never happened, so the pin was held for good. After Unpin from the chat's own menu (reached through Search) the chat came back into the list and the stale pin put it straight into Pinned.
- Fix: the pinned query has no key-shape hiding (hidden agents stay out), and an optimistic pin is dropped once the chat is in neither list. Proven live read-only on dev-host: the default-filter list returns such a chat, the pinned-style query returns 0 rows for it.
- Lesson: when two queries feed one screen (a list and its pinned section), their visibility rules must be the same rule, or an item can fall between them.

## #761: All projects "lost" a pin made in a project

- The All projects Pinned list is NOT read from the stored order (`chatFoldersView:allProjects`). Membership is the pin flag; the stored order only sorts. The reporting agent's database reading assumed otherwise; the 9 stale order entries it found are never shown.
- Real defect: a project and All projects keep separate orders and pinning writes only the scope it happens in. Unranked pins sorted AFTER ranked ones (`orderRowsByKeys`), and the section shows the first 6, so a pin made in a project fell below the cut in All projects. Now unranked pins sort first, as a local pin does. This reversed a pinned "new rows last" test.

## #756: the composer sent half-typed drafts on a desktop

- The only path that sends typed text without Enter or the send button is `handleComposerBlur`, meant for the iOS keyboard-dismiss gesture. Its device test `hasVirtualKeyboard()` read only the PRIMARY pointer (`pointer: coarse`); a touchscreen or convertible laptop can report a finger while a mouse is in use, and there every click away from the input sent the draft. Now it also needs no fine pointer (`any-pointer: fine`), and a blur from the whole page losing focus never sends.
- A voice note cannot send typed text: it carries only the draft's attachments.
- Open for the operator: phones still send on keyboard dismissal. Established chat apps do not.

## #748: one Speak Back reply, dozens of identical clips

- The Speak Back line ("Call audio_say first ...") rides the per-call trailing context (`withTrailingModelContext`, attached to EVERY model call of the attempt since `be936a97d`, 0.3.227). After `audio_say` returns, the newest thing the model reads is again "call audio_say first". No guard saw the loop: each success has a fresh timestamped file name, so the identical-result counter reset, and the failure breakers count failures only.
- Fix: `audio_say` speaks the same words at most once per run (the tool is built per attempt, so its own record is the run's); a repeat answers `already_spoken` with no TTS call and no file. The line and the `audio-respond` skill say "once".
- Lesson: anything on the trailing context is re-read after every tool result, so an instruction there must be idempotent ("if you have not yet ...", "once"), never a bare imperative to call a tool.
- Not changed: toggling Speak Back off mid-run takes effect at the next turn. The on/off entry is written with `appendSystemEntry` (its own session manager); `gateway/system-entry.ts` warns that a mid-run write that way can fork the transcript. Unproven here.

## Reports whose premise was wrong or that need the operator

- #747: the agent whose audio controls were "missing in Chromium" is sandboxed on that instance (`agent.sandbox.list`), and the page hides voice for sandboxed agents by design. Firefox showing them is the anomaly (the gate reads the project-scoped `selected` agent with a positional fallback, not the chat's own agent). The voice note itself needs no agent tools, since the gateway transcribes it before the turn.
- #752: every voice-note route calls Groq `whisper-large-v3-turbo` with no language and no prompt, and nothing rewrites the transcript. #720's fix shipped only its prompt half. Model, language setting and confidence handling are the operator's call.
- #753: five defects (notification copy, a link to a settled request landing silently on the generic list, an unrelated capability approval beside it, context behind a closed toggle, and capability requests with no bell entry or resume). `useRequestQuestion` always says "the current project".
- #760: `channels.status` reports only plugins that FAILED to load, so a Telegram plugin kept out by `plugins.allow` (status `disabled`) arrives as plain "not set up", and Set up only hands a prompt to the Help panel, which dedupes a repeat silently.

## Current retrieval

- [session index](../../../concepts/projects/session-index.md)
- an internal note
- [composer drafts](../../../concepts/projects/composer-drafts.md)
- [chat rendering and audio](../../../concepts/projects/chat-rendering-and-audio.md)
