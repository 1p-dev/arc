# Who is who in the web UI: a session's role on the team map and its short line on a team-chat card (2026-11-11)

Frank, 2026-11-11, looking at an arc where every session is the same agent: "it would be nice to see manager, or worker, or the role in these agent ui things, do we store that?" and "also in team chat, can we put the one line description if we have it, the short version - or if we dont ask the agents to supply one, the ui will show the full description as a link in the ui widget". The two surfaces were the team map (`ui/src/components/chat/TeamTreeModal.tsx`, thirteen identical faces) and a team-chat card headed "Dev-host → Dev-host" (`ui/src/components/chat/TeamChatMessageCard.tsx`).

## What the runtime already sent

Nothing had to be added to the runtime's answers. Since the arc teams work of 2026-11-10 every team row carries `arcRole`, `arcTeam` and `arcTeamsLed` beside `label`, `displayName` (the title) and `description`: `buildSessionGroupMember` (`runtime/src/gateway/session-utils.ts`) puts them on the row, and `session_team.get`, `session_team.tree` and `session_group.get` all build their rows through it (`runtime/src/chat-catalog/session-team.ts`). The UI's row type (`SessionGroupMemberRow`, `ui/src/monitors/hooks.ts`) simply did not declare them. A test now pins that on the real path: `runtime/src/agents/arc-teams.real-path.test.ts` starts a manager and a worker through the registered `teammate` tool and reads the rows back with `readSessionTeamTree` and `readSessionTeam`.

A team-chat card is different: its record (`UiTeamChatRecord`) names its two sessions by key and agent id only. Stamping titles or roles onto each message was rejected: the session's row owns those facts, a copy per message goes stale and would enter the chat sync's record comparison. Instead the card reads what the team reads have already brought into the browser.

## What was built

- **One module says who a session is**, `ui/src/components/chat/SessionPlace.tsx`: `SessionRoleBadge` (the pill "Manager" or "Worker", in the outline-pill style the "Parent chat" mark already used, a manager's in the foreground tone and a worker's muted), `sessionPlaceLine` ("arc1-ui-lead · in team-7c41 · leads team-a1b2", the tree tool's wording, undefined outside an arc) and `SessionShortLine` (one end of a card's header).
- **The team map**: each face with a role carries the pill on its bottom edge and names the role in its accessible name. The hover card, which is the `MemberDetail` the strip, its "+N" list and the map share (`AgentSlider.tsx`), shows the pill beside the agent's name and the place line under it. A session with no role, team or team led shows nothing new, and a label is shown only in an arc, where it is a position and not a spawn handle.
- **A team-chat card**: after each agent's name, the session's role pill and its short line. The line is the title; with no title, the start of the description; in an arc with neither, the label. When there is more to say (the description, the label and the teams) the line is a link, a Radix popover trigger, that opens them on the card. An outgoing card's two ends are a flex group each, so a header too long for one row breaks between the ends: on a phone the sender is the first row and the arrow and recipient the second.
- **How the card knows its sessions**, `ui/src/hooks/useKnownSession.ts`: a small store, per gateway client, of what any team read has said about a session key. `useSessionTeam`'s query function and the map's `session_team.tree` answer write to it (`rememberSessions`), and a card reads it with `useSyncExternalStore`. No request is added. A row that says what is already held notifies nobody, so a team refresh repaints no card. Capped at 2,000 sessions per gateway.
- **The `teammate` tool's `title` description** now says the title is "the short line people see for this session in the team tree and beside its messages". The title was already required on start (operator ruling 2026-09-16), so "ask the agents to supply one" was already enforced: a start with no title is refused, and the description fallback is for the sessions other paths start.

## Limits worth knowing

- A card knows a session only when a team read has returned it: the open chat, the chain above it and its own helpers (the strip's read, 64 most recent), plus every session of the tree once the map has been opened in that tab. A message to or from a sibling or a grandchild shows as before until then. Closing that gap means returning the lead's other helpers from `session_team.get`, one more indexed read per team refresh; not done, to keep the read as small as it is.
- A read-only chat mounts no strip, so its cards stay as they were unless another read has named their sessions.
- The store had to be provider-free: about twenty test files render the card with no `QueryClientProvider`, so a react-query observer in the card would have broken them, and a context provider would have had to go into `AgentRuntimeProvider`, which about fifty test files touch.
- The label is not drawn on a face: faces stand 72 px apart and "arc1-guide-lead" at the smallest type is wider than that, and under the face it would collide with the "You are here" marker of the row below. It is in the hover card.

## Verifying it

UI tests: `ui/src/test/team-tree-modal.test.tsx` ("who is who on the map") and `ui/src/test/team-chat-message-card.test.tsx` ("says which sessions a message is between"), the last of which goes through `useSessionTeam` and a fake gateway. jsdom proves none of the layout, so both surfaces were drawn in headless Chrome from a throwaway page under `ui/dev-cards/` (not committed) with made-up rows; the shots are in `.local/arc-build/ui-session-roles/`. The page needs a fake gateway with `onStatus`, since `agentsMonitor.start` reads it, and a Vite config inside `ui/` with its own `cacheDir`: a config outside the package cannot resolve `vite`.

## Two things the verification tripped on

- `scripts/check-landing.sh` in a fresh worktree failed its `platform-whole-tree` step twice for want of a link into the shared checkout: first `platform-tests/node_modules` (the step died in one second, `Cannot find package 'vitest'`), then `runtime/dist`, which `platform-tests/vitest.config.ts` points a few plugin-SDK subpaths at (`unit/onboard-status-cutover.test.ts` could not resolve `player-one/plugin-sdk/agent-runtime`). The four links and the one-step re-run are now a bullet in `dev-skills/testing-runner/SKILL.md`.
- Sibling agents of one Claude Code session share one scratchpad directory. Another lane wrote its own `verify.sh` there after this one had queued a lock run of a file with the same name, so this lane's turn at the test-runner lock ran the other lane's script (its three runtime test files and its lint, in its own worktree) and none of this lane's checks. Nothing was damaged, and it cost a second wait in the queue. Scratch files go in a folder named for the lane.

## Curation follow-up

Quick correction made: the worktree bullet in `dev-skills/testing-runner/SKILL.md`. Obvious related nodes: an internal note (the card), an internal note (the session tree and the strip) and `engram/inbox/2026-11-10-arc-teams.md` (the fields). The platform skill `runtime/assets/skill-data/player-one-ui/SKILL.md` describes the helpers map and the messages between agents and does not mention roles yet; it was left alone because another agent owns the arc skills.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
