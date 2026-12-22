---
created: 2026-07-16
updated: 2026-10-19
---

# Chat Header Controls

> **Placement revised twice on 2026-11-13.** In the morning all four controls moved to a strip beside the chat input (42a8116894); the same day Frank had information and the ⋮ go back to the top left as described below, and only **Share and the Chat settings gear** stand in a strip just outside the input's right edge (`ChatControlsDock`, which `ChatHeaderControls` portals them into from `Thread.topLeft`). Where the thread is under 875px, on a phone and beside tabs, "Share…" and "Chat settings…" lead the ⋮'s menu instead, and the ⋮ wears a red mark while the chat shares; Share itself is the alerts' red (`--destructive`) while the chat shares. Detail: [the strip note](../../inbox/2026-11-13-chat-controls-strip.md), [the revision note](../../inbox/2026-11-13-chat-controls-strip-v2.md) and the `ui-header` skill. Share no longer leads the top-left pill: it is the strip's, or the menu's.

Two compact floating controls sit on the floating row's pill at the top-left of a real chat transcript: an **Info** button that opens chat metadata, and a vertical three-dots **Actions** button that opens chat actions. There is no full-width header row and no in-flow title badge.

## Operator decisions

- Chat controls must not reduce the usable chat height or create a full-width
  header row. The controls are passed through `Thread.topLeft`, whose absolute wrapper reserves no transcript row. The wrapper stays `pointer-events-none` while `ChatHeaderControls` restores pointer events only over the controls themselves.
- **Phones are the exception (2026-10-12, an internal plan 97).** On a phone the thread spans the screen's width, so the floating controls sat over a card's heading and over a reply after a "Start of reply" jump. The operator: the thread keeps a clear band under them. Under the phone breakpoint `Thread.tsx` draws the corner slots in an in-flow band (`data-thread-corner-band`, same 8 px and 12 px insets, 4 px under the panel) above the transcript, so the viewport starts under the controls; the band is hidden (not unmounted) while the composer's field has focus, as the tab bar is. The desktop keeps the floating corners and the rule above. Detail: an internal plan and [[chat-thread-phone-layout]] (the band, the pills' room, whole footers, press targets). On the desktop the corner may pass over scrolled content (B64, [[ui-shell-rework-rulings]]); beside tabs the controls stand in a band in flow (an internal note).
- **One floating row (2026-10-12, an internal plan).** The controls' container is the floating row's shared surface, `.shell-float` in `ui/src/index.css` (h-8, `rounded-full`, opaque `bg-card` on the raised tier, the square ClearType backing), the same class the search pill and the status corner wear. It is the mock's `.chat-controls`: 4px side padding, 26px round buttons 4px apart with the corner's 16px glyphs at a 1.75 stroke, and a 44px-tall touch reach on coarse pointers. `Thread.tsx` puts it 10px down, 12px in while the sidebar is pinned and at 50px (right of the sidebar icon) while it is hidden or peeking. The translucent blurred card it replaced broke ruling 4. The `flat` variant in the Sidekick bar keeps its own sizes.
- The abandoned intermediate design put the **title** in a top-left **badge**
  and considered hiding that badge on downward scroll. **Do not restore that title badge.** The operator explicitly simplified it to the two floating controls. This warning is about the badge and its scroll-hiding, **not** about the corner: the current controls are deliberately top-left and must stay there. Do not read this bullet as a reason to move them back to the right.
- The subagent visibility option is intentionally absent from ordinary chats.
  Having several agents represented elsewhere is not enough; the current session must have spawned a direct child before the option appears.

## Key files

- `ui/src/components/assistant-ui/thread/ChatHeaderControls.tsx` -- owns both
  controls, the Info popover and the Actions dropdown.
- `ui/src/components/assistant-ui/thread/Thread.tsx` -- the `Thread.topLeft`
  slot (declared at :122, destructured at :434, rendered at :882-887). This is the live slot and was never removed. `Thread.topRight` was a transient 07-13 name and no longer exists anywhere in `ui/src`.
- `ChatArtifactWorkspace` -- installs `ChatHeaderControls` for both compact and
  desktop chat layouts whenever a real `sessionKey` exists. Both call sites (`ChatArtifactWorkspace.tsx:1598` and `:1638`) pass `topLeft={sessionKey ? <ChatHeaderControls sessionKey={sessionKey} /> : undefined}`.
- `ui/src/test/chat-header-controls.test.tsx` -- component coverage.

## Information panel

The Info popover has an accessible `Chat information` label and a pointing nub. It shows the cleaned chat title with a pencil that opens the shared rename dialog, plus the primary agent, the creation date, the number of unique agents represented by the session group, the last-message age, and message count and model when the session index supplies them.

Metadata comes from `session_index.get`. The displayed title is derived from that session-specific response rather than from `SessionContext.chatTitle`, because the context title can still belong to the previous session during a switch. A successful metadata read writes the cleaned title (including `null`) back to the active session context, so an untitled chat clears a stale title. `session_index.updated` refreshes are filtered by `event.entityId === sessionKey`; unrelated session events must not refetch every visible chat header. The rename dialog restores focus to the originating Info or Actions trigger after it closes. See [[session-index]] and [[chat-metadata]].

## Actions panel

The three-dots menu contains Rename, Fork, Pin/Unpin, and a `Subagent chats: Shown` / `Subagent chats: Hidden` entry that appears only when the active chat has at least one direct child session.

- Pinning uses the point RPCs `session_index.pin` and `session_index.unpin`,
  avoiding a full pinned-session list read.
- Forking calls the existing session fork helper, continues the new session,
  then navigates to its chat route (ordering matters and is tested).
- Rename uses `renameSession` and updates local metadata after success. Opening the dialog and saving unchanged text only closes it. Sidebar `useInlineRename` likewise compares the trimmed value with the opening value and writes only a non-empty change; blur alone is not a rename. A same-text `sessions.title.set` call would still turn an auto title into protected user provenance. Tests: `useInlineRename.test.ts` and `chat-header-controls.test.tsx`. Stale-overwrite compare-and-set was considered but not built; this fix does not explain reports of a deliberately renamed title later stored as auto.
- The subagent entry reuses `SubagentInlineContext` (see
  [[handoff-and-forge-discovery]] for `SubagentInline.tsx`). Its whole row has a pointer cursor and does not wrap. The shadcn checkbox's built-in indicator is hidden in favour of a persistent boxed checkmark: muted grey when child transcripts are hidden, primary filled when shown. Labels are capitalised `Shown` and `Hidden`.

The menu also offers Team messages, all chats with Show/Compact/Hide radio choices when this is an eligible operator chat and the thread contains a team card. It writes the instance-wide operator-card setting, not a per-chat override; hosted and helper chats always show their conversation. See an internal note.

## Radix gotchas

1. `DropdownMenuContent` defaults `arrowPadding` to 40px. On the outermost
   top-left trigger that constraint prevents the arrow centring, and Radix hides an arrow it cannot centre. The Actions menu overrides `arrowPadding={4}` so its nub stays visible near the left viewport edge. The gotcha is about proximity to *a* viewport edge, so it survived the move to the left corner unchanged (`ChatHeaderControls.tsx:345`, alongside `align="start"`).
2. Clicking Info while Actions was open briefly opened then closed Info: the
   closing dropdown restored focus to its own trigger after the popover opened, which the popover read as focus leaving. The inverse switch had the same risk. Fix: the Actions menu is non-modal, trigger pointer-down records a panel hand-off, and each panel conditionally prevents close-autofocus while focus is moving to the other trigger. **Do not** replace this with unconditional autofocus suppression, because ordinary keyboard closure should still restore focus.

Both panels carry nubs.

## Removed surfaces

`ChatTitleBadge`, `ChatArtifactWorkspace.threadTopLeft`, `SubagentInlineIndicator`, and the standalone `SubagentInlineToggle` were all removed. `Thread.topLeft` is **not** among them: it is the live slot that carries the controls today.

## Verification

`chat-header-controls.test.tsx` covers the two triggers and Info metadata, creation date and unique-agent count, conditional absence/presence of the subagent option, both checkbox states plus toggling, rename from both the Info pencil and the Actions menu, fork/continue/navigation ordering, and switching each way between Info and Actions without the target panel closing. At completion: `vitest run src/test/chat-header-controls.test.tsx` = 9 passing, `tsc -b` clean, targeted ESLint clean (only two pre-existing hook warnings in `ChatArtifactWorkspace.tsx`), LF-only and `git diff --check` clean.

Full detail: an internal note. That event and its inbox note predate the 2026-07-15 move and still say `Thread.topRight` / top-right throughout. They are stale on placement only; read their metadata, RPC and focus-handling detail as still accurate.

## History

- 2026-07-16: Created from the 2026-07-13 inbox note. Captured the floating
  Info/Actions layout, the `session_index.get`-driven metadata and title-derivation rule, the pin/fork/rename/subagent actions and their RPCs, the two Radix focus/arrow-padding gotchas, and the removed title-badge surfaces. The source note was already two days stale, so the doc initially canonised the placement inverted (top-right, `Thread.topRight`, and `Thread.topLeft` listed as removed).
- 2026-07-16: Corrected against the working tree. Commit `d49ff23b9`
  ("ui(chat): move controls to top left", 2026-07-15) moved the controls to the **top-left** via the live `Thread.topLeft` slot; `Thread.topRight` never survived 07-13 and exists nowhere in `ui/src`. Also fixed the `thread.tsx` citation to the tracked `Thread.tsx`, re-anchored Radix gotcha 1 to the left viewport edge, and defused a revert trap that could have read as a mandate to undo the operator's 07-15 move. **Provenance:** the 07-15 move has no inbox note and no event-log entry, so code and `git log` are its only record. Three skills already state top-left -- `plugin/skill-data/player-one-ui/SKILL.md:77`, `plugin/skill-data/ui-header/SKILL.md:27` and `plugin/skill-data/ui-layout/SKILL.md:25`, all updated by the same commit. This doc must agree with them; if it ever disagrees again, the code and those skills win.
