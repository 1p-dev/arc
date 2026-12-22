---
date: 2026-11-25
kind: decision
tags: [thread-layout, team-chat, team-chat-display, show-compact-hide, footer, steps-only, tools_load, chip, TeamChatChip, team-runs, turn-footer-owners, operator-bubble, mergeSender, timelineAfter]
topic: in compact and hide each reply with words keeps its own footer and only empty replies fold; each run of messages between agents is one chip on the footer row just above it
---

# Per-reply footers, one chip per run (T-chat-footers, 2026-11-25)

Replaces two parts of [the thread layout model](2026-11-23-thread-layout-model.md) (decision D-55a98ed3a5dc): "one footer per turn" and "the chip on the turn's footer". Frank, 25 Nov 2026: at 09:55, "I asked you to aggregate the cache lines when there was nothing between them, i.e. an agent hadn't replied with anything, so it was just individual empty cache lines. Now it's making one status line for all." At 10:06, "i wanted the icons of teammate chat to be independent of the turns and sit where they revealed text, if one turn sends two messages but they have some narrative between them then the msg icon should show 2 times, always revealing msgs below it", and of the chip beside a running progress line, "it was ugly because it not lined up vertically". At 10:07 he called the chip inline at the left of a footer row, level with its time, "nice". Show mode is unchanged (Q4, R-b5303bdaa9dc, is still his to answer).

## Footers (`ui/src/lib/thread-layout/turn-footer-owners.ts`)

- A reply with words (`body`) draws its own footer. A settled reply with nothing to read (`silent`: a `tools_load`, a silent wake, a teammate step) gives up its row: its steps and usage fold into a footer beside it. A reply running with no words yet (`starting`) draws its progress line and takes the empty replies waiting before it, so they show in its footer once it settles.
- **Backward first:** an empty reply joins the nearest earlier settled reply with words, if nothing is drawn between them. Else it waits for the next reply that draws (one with words, or the one running now). Empty replies left with no footer share one bare row, owned by the last of them. Backward first because the thread is pinned to its bottom: a footer already on screen only gains steps and never loses its row or changes height when a later reply lands.
- **What blocks a fold:** another reply with words, a reply still running, and a notice drawn after a row (`hasNoticeAfter`: the converter folds timer callbacks, restarts and other system notices onto the row before them as `metadata.custom.timelineAfter`, drawn by `InlineSystemTimeline`, so they are not rows the layout sees). Messages between agents do not block: folded behind a chip, they are no more drawn than the empty replies. This is why Frank's 09:55 thread drew one footer for four replies with a timer notice between them: the notice was invisible to the old layout.
- **Over the whole thread, not per turn** (`footerOwners(footerPieces(rows))` in `build-thread-layout.ts`; `drawTurn` reads the map). An incoming message nobody asked for starts a turn of its own (`turn-stamp.ts`), but it is folded behind a chip, so nothing is drawn where the two turns meet and a fold crosses it: the silent wake after a teammate's message joins the footer of the reply above the message. The first build swept each turn on its own and left exactly that wake as a bare row of its own, which is Frank's item (a) of 24 Nov ("team-chat messages landing between them break the grouping"); the browser check of `thread=frank` caught it. What does stop a fold: a user row of any kind (the operator's words, a task card, an inter-session post), a system row or divider, and a reply of another author than the reply before it (`breakBefore`). A coding harness's report is a message between agents and does not.
- The footer names its own reply's time (`TurnFooter.at`, which replaced `firstAt`/`lastAt`), its model last, and the usage of every reply in it, summed with `mergeAssistantUsage`. `RowPlan.footer` is `own`, `turn` (replies folded in, `plan.turn` the sums) or `none`.

## Runs and chips (`ui/src/lib/thread-layout/team-runs.ts`)

- Laid out over the whole thread after the turns, from each row's own plan (`runStandOf`): a message between agents is a `card`; a row that draws nothing (a folded empty reply, a quiet row) is `through`; a row whose footer row is on screen is a `host` (a settled reply with a footer, a bare row's owner, the operator's own bubble); anything else drawn ends what stood above (`end`): a reply still running, a footerless user row such as a task card, a system row or divider.
- A run is a stretch of cards with no host or end between them. Its id is its first card's row id (`TeamTally.runId`), which holds as cards join, so an open run stays open. The structure never depends on `open`, so opening a run moves nothing between footers.
- The chip goes to the host just above the run (`RowPlan.chip`), one run per host. With no host above (the start of the thread, right after a running reply or a task card), the run's first card carries `RowPlan.line`: the line in the flow (compact) or the marker (hide), as before. A notice after the host stops folding but does not move the chip (Dev-host, 10:15).
- A running reply never hosts: its footer slot holds the progress line, which sits 8 px lower than the settled row on purpose (an operator ruling of 6 Sep 2026), and that offset was the misalignment in Frank's 10:08 shot of a Claude Code chat. A Claude Code agent's own `acp` chat is not the "harness chat" `teamChatDisplayExemption` exempts (that is a chat a harness started, `isHarnessChat`), so compact applies there.

## The operator's bubble as a host (`ui/src/components/assistant-ui/thread/operator-bubble.ts`)

- `UserMessage` has many early returns that draw a user row as something other than the operator's bubble (task events, restart nudges, the tools-loaded marker, worker cards, a caller's words, team-chat records...). None has the footer a chip stands on. `drawsOperatorBubble(row)` repeats those checks, `layoutRowOf` sets `LayoutRow.hasFooter` from it, and `isOperatorBubble` in `names.ts` reads it. `operator-bubble.test.tsx` renders every case through the real `UserMessage` and fails when the predicate and the component disagree, so a new early return added to one side only cannot silently lose a chip.
- The chip on the operator's footer row (`OperatorFooterRow`, `data-operator-footer`, the column's full width): `gutter` placement in the avatar column on a wide page, `edge` placement at the column's left edge where there is no gutter (a phone, the narrow chat beside the tabs). On a reply's footer the no-gutter placement is `inline`, the row's first item, the look Frank liked at 10:07.

## Same-sender merge (`MODE_RULES.mergeSender`, compact and hide)

The operator's bubbles that follow one another with no notice between them read as one: `continues` on the later (no name, no avatar, `mt-0`), `footer: "none"` on every bubble followed by another, so the time and actions stand under the last only, and the last hosts the chip. Cost: the per-message actions (fork, rewind, delete) are only on the last bubble of a group. Replies are not merged: a reply with words keeps its own footer, and `mergeConsecutiveAssistant` in the converter already merges adjacent assistant rows.

## Checks

Unit: `thread-layout.test.ts`, `thread-layout-runs.test.ts` (fixtures in `thread-layout-fixtures.ts`), `team-chat-runs.test.tsx`, `operator-bubble.test.tsx`. Real browser: `ui/dev-cards/gallery-thread-layout.{tsx,check.mjs}` with `?thread=frank` (shaped like the 09:55 shot), `running`, `starting`, and `?squeezed=1`; the check measures every chip's centre against its footer's time text (within 1 px), its placement and that it adds no height, in show, compact and hide, on a page, a phone and beside the tabs.

## Not done

D-f4ec315b9104 (compact never names the operator or the chat's own agent) is not built; it went to the Arc UI division's inbox as found-not-built. Dark theme was not shot. A run that arrives right after a reply still running shows its line until that reply settles, then moves to the chip on its footer.
