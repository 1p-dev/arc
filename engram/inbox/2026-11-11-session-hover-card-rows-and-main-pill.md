# The session hover card in rows, and a "Main" pill for the main chat (2026-11-11)

A follow-up to the session roles work of the same night (an internal note, commit `6ee445eff2`). Frank looked at the hover card on a face of the team map and said "cleanup this bit, it's not well formatted" and "maybe use some better formatting overall there"; he also agreed the main chat should carry a pill like the managers and workers do.

## The hover card

The card is `MemberDetail` in `ui/src/components/chat/AgentSlider.tsx`, shared by the strip's tooltip, its "+N" list and the team map. It said the label, the team and the team led as one run-on line ("arc1-outreach-lead · in team-7c41 · leads team-c3d4"). It now reads top to bottom, each fact on its own line:

1. the agent's name with the role pill;
2. the position's label, in the foreground tone at medium weight, wrapping when long (it is what tells one specialist from another);
3. the title (the card's existing `summary` line), left out when it would only repeat the label;
4. the team rows, `SessionTeamRows` in `ui/src/components/chat/SessionPlace.tsx`: a two-column `dl`, a quiet muted label ("Team", "Leads") and the id in the foreground tone, and only the rows that apply;
5. the description, the task and the status line, unchanged.

A session with no role, team or team led draws none of the new lines and its markup is what it was. `sessionPlace` is the one reader of "is this session in an arc, and where"; `sessionPlaceLine` (the one-line form) is now only the team-chat card's "About this session" popup, which was not part of this request and still says the place on one line.

Two layouts were drawn and compared in headless Chrome, light and dark: A, the rows above; B, each team as a small uppercase caption over its value, two cells side by side. A was kept: B's captions are a second and third piece of small capitals beside the role pill and compete with it, and B costs a line for a session in one team. The shots are in `.local/arc-build/ui-hover-card/` (`variant-a-*`, `variant-b-*`, `chosen-phone.png`, `main-badge-light.png`).

Decided by Frank and not to reopen: the pill says "Manager" or "Worker"; a specialist shows as Worker and is told apart by its label and title; no label chip on the faces or in a team-chat card's header.

## The Main pill

Arc stores no role for the main chat: nothing started it, so no `teammate` start placed it. It founds the top team, so its row carries `arcTeamsLed` and neither `arcRole` nor `arcTeam` (`runtime/src/sessions/arc-team.ts`: "the main chat only leads"; `buildSessionGroupMember` copies the three fields to the row as stored). The UI's rule, in `sessionRole` (`SessionPlace.tsx`), is therefore: **no role, in no team, and leads a team is the main chat**. A chat outside an arc has none of the three and gets no pill; a session with a role keeps its own word however many teams it leads; a role-less session inside a team is a member and gets none. The runtime's tree tool words the same case the same way (`teamPhrase` in `runtime/src/agents/tools/subagents-tree-view.ts`: "for the main chat `leads team-arc`"). No runtime change was needed.

The pill is the same `SessionRoleBadge`, in the foreground tone like a manager's, and shows wherever the other two do: the face on the map (and its accessible name), the hover card and a team-chat card.

Two edges of the rule worth knowing:

- A main chat that has not yet started anyone into a team leads nothing, so it has no pill until its first placed start.
- A helper nothing placed (a `sessions_spawn` helper or a harness session inside an arc) that then founds a team by naming a new one on a `teammate` start has the same three fields as the main chat, and would read "Main". The row cannot tell them apart; if this turns up, the tree read knows every row above a session and could require that none of them is placed.

## Verifying it

`ui/src/test/team-tree-modal.test.tsx` ("who is who on the map") and `ui/src/test/team-chat-message-card.test.tsx` ("says which sessions a message is between"). The screenshots came from a throwaway page under `ui/dev-cards/` (not committed), as in the earlier note; a card gallery that mounts `MemberDetail` on the tooltip's own surface classes shows every kind of session side by side, which a hover over the map cannot.

One trap met: `git stash` in a worktree writes to the stash every worktree of the repository shares, so a `stash` and `pop` around a screenshot can pop another session's entry. Copy the file aside instead.

## Curation follow-up

Obvious related nodes: the earlier note above, an internal note (the session tree and the strip) and an internal note (the card).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
