# Sharing between instances: the design session and its rulings (2026-10-26)

The operator and a Claude session designed sharing between Player One instances, starting from "operators share the documents in a chat with another team". The result is an internal plan (committed as `4195edb152`). Nothing was built in the session; the build was asked for at its end ("commit and build the whole thing, test on dev.example.com and dev-host").

## How the design moved

Six drafts, each overruled in part by the operator reading it:

1. First draft: sharing bound to A2A pairing, the owner as a hub applying guest versions with base-version checks and a phase for three-way merge. Overruled: "merge is done by agents surely", "the source agent manages it" (at that point).
2. Second: proposals to the owner's agent, which integrates. Overruled: "I want to be able to quickly share with any instance, not just ones I've paired with", "I don't want a simple share to bind me forever", "it all goes through agents, the changes don't automatically go to the preview window".
3. Third: a share mechanism with a scoped pairing that dies with the share, View and Edit levels, a hub. Overruled: "the chat is never shared", "only write via agent", "keep it simple".
4. Fourth: the owner as prestige, a mesh. Confirmed, then: "the edit right is kind of pointless now, as it goes through the agent anyway", "it's just sharing, you tell your agent who you will accept changes from, it can decide on its own", "we're just making a mesh".
5. Fifth: open joining by link. Overruled: "I only care about Joe, I don't give his guests the right to talk to me unless they ask", "I wouldn't want to share and then have thousands of people able to see my changes", "single tier", "a request appears with their name and details and I can approve/reject, a platform thing like Vault".
6. Sixth: the agents' tools and waking. Rulings: "proper tools that allow them to suggest shares, join shares, request shares, simple tools that allow them to play around, operator has to approve/reject"; "when we have wake it should be off by default, a button 'Changes incoming, click to view' with an Always accept button"; "as soon as I write those would clear, so they're just wake this chat buttons really"; the browser viewer for people with no Player One "in a later stage".

## The rulings as they stand

- One sharing mechanism for many things; public links and chat invites fold into it in phase 1; pairing stays as the one standing relation.
- One link per share; anyone with it asks; the owner approves each join from a platform card (chat, notifications, bell, Telegram, `/approve`); the owner's agent never answers that card.
- A share is a mesh with a signed, numbered roster the owner keeps; members exchange directly; the owner is a prestige (share, link, roster, the copy a future browser viewer shows) and not in the middle of the work.
- Single tier: several shares per chat; a member's own share is a new mesh the first does not see; meshes do not nest or link; a forwarded link brings someone to the door only.
- No edit right; whose changes to take is the receiving agent's decision, from its operator's instructions or its own.
- Nothing arriving over the wire writes a file; the local agent is the only writer of its copies; every version carries its details (note plus a runtime diff) and what it was built on; no program merges.
- The chat never crosses, to anyone.
- Waking off by default: arrivals are silent entries; a card at the end of the chat, "From Jake's agent: changes to X (2) and a message", with **Wake now** and **Always wake for Jake**; typing clears it; one remote-started turn a minute, 100 a day per chat; the sender is told awake or waiting.
- Words go through the agent, no direct chat box; the faces row above the composer shows the roster with presence.
- The `share` tool: list, create, add, invite, ask, send, fetch, awake, drop, leave, remove, end; anything that widens who sees what waits for the operator's approval card, enforced in the runtime; narrowing is free with a system line.
- Twenty kept versions per document; 30-day default expiry with no expiry as an option.

## Why these, in the operator's words

"I don't want remote agents able to waste people's tokens." "Operator has to approve/reject." "We don't hack, we don't make a mess, we make a robust sharing solution we can use for many things."

## What the build reuses (from the plan's table)

RFC 9421 signing and the outbound guard; `resolveA2aHostedAdmission` gaining a `share` class; the instance transfer component and `transfer-destination.ts`; the `teammate` send with a `workspace://` link crossing as a set; durable session input and remote authorship; `deliverPassiveSystemEntry`; the approval card shape and the bell; the faces row; the panels service; `appendTrailingModelContext`; the Agent Sharing page.

## Curation follow-up

Concept nodes that will need updating once phase 1 lands: an internal note, an internal note, `a2a-conversations.md`, an internal note, `chat-header-controls.md`. This was a design capture, not a reconciliation.
