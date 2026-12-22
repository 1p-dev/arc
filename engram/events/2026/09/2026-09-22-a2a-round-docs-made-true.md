> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A sharing: what the plan and the skills said wrongly after the team-chat ruling, and why

Date: 2026-09-22. Lane `{docs6}`, branch `lane/a2a-docs6`. Living docs: an internal plan, `runtime/assets/skill-data/ui-connections/SKILL.md`, `runtime/assets/skills/agent-sharing/SKILL.md`.

## Why the documents went wrong all at once

They were true when they were written and all four were written before 2026-09-21. Late that day the operator ruled that **a shared chat is a TEAM CHAT**: reply capture, whispers and reply tracking were cut together, and the hosting agent reaches the other instance only by an explicit `teammate` send to its own hosted session key. That one ruling moved the fact every document hangs off, so each of them went false at the same moment in a different way, and none of them looked broken on its own.

The design each document described was the one where the hosting agent's PROSE was transport. That is what let a memory notice and a quoted tool error cross in the first live try-out, and what stopped an operator talking to their own agent in a shared chat without the answer being read on the other side.

## What each said, and what it says now

- **`PLAN.md`** still described the round of 2026-09-21: files deferred to the end, the public endpoint refusing `not_implemented`, the two test instances behind main, and a release gate in the root `TODO.md` that no longer exists. It now states main `9c8aaae16` at schema 54, the team-chat model, files travelling both ways as sets, the open endpoint live, and the four things actually left: the operator's live try-out, the `/webhooks` route on the Kubernetes ingress, the removals lane, and the deferred list.
- **`docs/conversations.md`** made two claims that the ruling reversed. The reply source "answers the conversation's chat tail, which is the same as this task's reply only while that chat has ONE writer", and the projection let a reply cross "because it is an assistant row". Neither is true of a paired share: the source recognises an outgoing team-chat row whose sender and recipient are both the hosted chat's own key (`a2a/conversation/peer-send.ts`), so prose, the owner's own messages and any later writer's rows are passed over and a second writer costs nothing. The one-writer sentence now belongs where it is still true, the jailed agent's chat, which crosses by assistant rows because a jailed agent has no `teammate` tool and whose owner door is therefore shut.
- **`ui-connections`, "Is this safe?"** told an operator the other side "get its replies". It now says only what the agent deliberately sends reaches them, that its ordinary replies stay in the chat with its operator, who can talk to it there privately, and that a sandboxed agent is the exception.
- **`agent-sharing`** told an agent to send a file back by naming a `workspace://` link "in its reply". The offer is read out of the text that CROSSES (`a2a/files/conversation-files-offer.ts` through the reply source's `local_message` arm), which is the send, so a link left in prose makes no set. The two-instance file journey proved both halves of that. The platform-test pin moved with the sentence and carries the reason.

## The lesson worth keeping

A ruling that moves what a subsystem's central fact IS falsifies every document written against the old fact, including ones that never mention the ruling's own words. The four here were found only because a lane was sent to check them one by one against the code. When a fact of that size moves, list the documents that hang off it in the same breath as the change, rather than trusting that the ones naming the feature are the ones that went wrong.

## Left, not done

- an internal plan still says a hosted agent sends a file back "in its reply", the same error corrected in `agent-sharing`. Outside this lane's brief; named here so it is not lost.
- `PLAN.md`'s "Other lanes are editing ... right now" sentence and its "Pairing must be mechanically sound" section (which still reads as planned, although wire 4 landed) were left for the same reason.
- an internal plan, the tracked coordination log, still carries the state of 2026-09-21 at `c12575d1e`, schema 50.

## Current retrieval

- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
