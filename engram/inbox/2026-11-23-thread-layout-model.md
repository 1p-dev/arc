---
date: 2026-11-23
kind: decision
tags: [thread-layout, team-chat, team-chat-display, show-compact-hide, turn, footer, tools_load, steps-only, mergeConsecutiveAssistant, mergeAssistantUsage, TeamChatRuns]
topic: one pure layout decides what the thread draws around an agent's messages; one footer per turn in compact and hide
---

# The thread layout: turns, one footer, no empty rows (T-caa759935e8b, 2026-11-23)

Frank, 14:31 to 14:34 and at 16:57 (decision D-55a98ed3a5dc in the Arc UI division's record): compact team chats showed stacks of "1" lines, footers and empty rows around one agent turn; he asked for the pieces to be aggregated, "including the caching and summary lines", and for properly centralised code across the display modes. PR 1 (#178) is the model, the merged footer and the one line per turn. PR 2 (stacked on it) is the gutter chip and the names rule.

## The cause

Team-chat rows are user-role rows (and an outgoing record can be an assistant-role row), so they split one agent turn into several assistant rows, each with its own footer. A reply with only steps (a `tools_load`) was classed `other` by `buildTeamChatRuns`, so it also ended the run: a turn with a `tools_load` between each pair of messages drew a "1 message" line (compact) or "1" marker (hide) for each message, and each steps-only reply drew a bare footer row.

## The model (`ui/src/lib/thread-layout/`)

- `buildThreadLayout(rows, { mode, exempt, ownAgentId, open })` returns blocks (`user`, `turn`, `card`, `other`) and a plan for each row that does not draw as it always did (`RowPlan`: `draw`, `footer`, the `line`). No React, no clock.
- **A turn** is the run of one author's replies, the messages between agents they sent and received, and the rows drawn as nothing. The operator's row (a steer in the middle of a reply included) ends it, and so does a reply of another author: a failed attempt, an imported reply, a scheduled task's post and a voice line each keep a key of their own, the same rows the reply merge keeps apart. A quiet row never starts a turn.
- **Adjacency is the rule.** The live reply (no seq) and a team-chat preview (no seq) fall in by position. The runtime stamps `turnNo` only on the operator's row and on an incoming message between agents (both wake the agent), never on a reply (`turn-stamping.ts`, pinned by `chat-history-index.test.ts`). So the one check is on an incoming message: if nobody asked for it (the agent has no message out that no answer has settled, `turn-stamp.ts`) and its turn is not the one that opened the block, it starts a new block. The answer to a message the agent sent is numbered as a turn of its own and still joins, and a fan-out counts its asks so the second answer joins too.
- **A turn's id** is its head row's id, so a card that arrives later joins the same turn, open or closed as it was. The `open` set holds turn ids.
- **One footer per turn** (`turn-footer.ts`), drawn by the last reply with something to read, else by the last reply: the last reply's time, steps summed, models (the last to answer last), and usage summed with `mergeAssistantUsage`, which moved from `message-converter.ts` to `thread-layout/merge-usage.ts` so a turn and a merged reply sum the same way. Its log opens to every reply's steps, ruled by each reply's time and usage (`turn-log.ts`, `TurnLogRule.tsx`).
- **A reply with nothing to read is never a row of its own** in compact and hide, except while it is the reply running now: its progress line is what the operator watches.
- **Each mode is a row of one table** (`mode-rules.ts`): `aggregate`, `teamPieces`, `tally`. `show` aggregates nothing and is drawn as before, footers and bare footer rows included (Q4 is open: whether show merges footers too is Frank's to say).
- The layout dedupes nothing. A duplicated tail (the overlay and the durable row, as in #173) is a turn with one piece more, not a second stack of footers.

## How the thread draws it

`TeamChatRunsProvider` (`components/chat/TeamChatRuns.tsx`) lays the thread out for every change and puts each row's plan in a store (`thread-layout-store.ts`) that rows subscribe to, so a streamed chunk wakes only the rows whose plan changed. `TeamChatFold` draws the line, the card or nothing; `AssistantMessage` draws its footer as the plan says. What a reply puts on screen moved out of `AssistantMessage` into `reply-segments.ts`, so the layout asks the card's own function.

## The converter (Q6)

`mergeConsecutiveAssistant` never looked at `teamChat`, so an assistant-role record folded into the reply before it kept that reply's (absent) record and lost its own. Neither direction merges now (`message-converter.test.ts`, "keeps a team-chat record apart from the reply around it"; red on the old code, green after).

## The chip and the names (PR 2)

- **The chip** (`components/chat/TeamChatChip.tsx`): a 28 px pill (size B: 14 px icon and the count, about 40 px wide), centred in the 32 px avatar column, absolutely placed in the footer slot so it adds no height, drawn by the row that draws the turn's footer (`RowPlan.chip`). Names are in its title and label only. Hide keeps it, muted (`quietTally`). Where there is no gutter (`!outboard || squeezed`: a phone, the narrow chat beside the tabs) it is the last small item of the footer row before the actions menu.
- **A turn with no footer** (only harness reports, say) keeps a line (compact) or marker (hide) in the flow, on its first message (`RowPlan.line`). Not built: the chip on the operator's own row for such a turn (the right gutter, the spike's host).
- **Names** (`thread-layout/names.ts`): in compact and hide, the operator's name and the own agent's are left out (`RowPlan.showName: false`) while nobody else takes part; the avatar moves up to the first line (`mt-0` for the name row's `mt-3`). A teammate (a message between agents with another local agent, folded or open: Frank, 21:27), an agent from outside, a guest or caller (`remotePeer`, `caller`, `localSource`), another session of this installation (`interSession`: a harness peer's post, which also counts the older task and restart cards, a name shown where one could have been left out), another agent's reply, an imported or scheduled reply, or a voice line brings every name back. A failed attempt of the own agent and a connected instance's notice count for nothing. The rows are only what the chat has loaded and the runtime does not say who takes part (`session.participants.get` is a shared chat's people), so the decision is sticky: once names have shown in a chat they stay while it is open (`TeamChatRuns.tsx`, `namesSticky`). They still appear once, when an older page with a teammate loads.
- **While the footer's reply is only starting** (running, nothing to read yet) it draws only its progress line, so no chip stands beside it: the line in the flow stands on the first message until it has words (review of #182).

## Not done

Show mode's footers (Q4). Dark theme shots. The chip on the operator's side.
