> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A section 04: public links on the page, honest remote agents everywhere, shipped sharing guidance

Lane `{04}` of the 2026-09-20 A2A sharing round, branch `lane/a2a-04`. Four increments, all on main: `98fdbc0fb`, `f946ef173` (landed inside `a2cdca884`), `50361aaec`, `91988db5a`.

## The public-link control, and why its words are a copy

`runtime/src/a2a/open/limits.ts` owns the sentences an operator reads about which protections a public link has and which it has not. The UI cannot import across the wire, so `ui/src/lib/a2a-open.ts` is a copy pinned by `runtime/src/a2a/open/limits.ui-parity.test.ts`, in the manner of `contract.ui-parity.test.ts` and `agent-execution-kind.ui-parity.test.ts`. The pin also fails when a new entry joins `A2A_OPEN_ADMISSION_DENIAL_REASONS` with nobody having worded it, so the refusal counter on the page cannot start showing an operator a raw token.

The three business limits are asked with every box EMPTY, which is the operator's ruling of 2026-09-20 rather than a default ("imagine a customer gets cut off because of an arbitrrary limit during a sales call!"). What an empty form comes to is rendered in the owner's words before any click, which is where the retention sentence appears: with no window, a visitor's chat is kept until somebody deletes it. Lane `{08b}` flagged that consequence as a thing nobody had been asked about.

The nine always-on guard sizes are never copied into the UI. The create form says flood protection is on and that its sizes appear on the link once it exists; only a row from the server renders the numbers.

## Eligibility asks the positive predicate first

`agentRunsLocally` and then `sandbox`, never `!isRemoteAgent`. An undescribed roster row is a third answer, and offering to put an agent this instance cannot say it hosts in front of the public is what that predicate exists to prevent. The disabled control's reason is `a2aRefusalSentence("not_sandboxed")`, the runtime's own refusal, so a person who reaches the server anyway reads one sentence rather than two.

## Refreshing an imported agent's card: the roster is not the row

`a2a.imported.refresh` is a thin gateway handler over `refreshImportedA2aProfile`. An unreachable peer is NOT a refusal: the service answers with the card the row already carried and `fetched: false`, and the handler passes that through, so a surface keeps showing the name the operator approved instead of blanking it because somebody else's machine is off.

**A refresh used to change the face everywhere and the name nowhere.** The publication row is what the Connections page reads; the roster reads the agent's config entry, written once by `registerImportedAgent`. `renameImportedAgentEntry`, exported from `register-imported.ts` so the config write sits beside `importedAgentName`, closes that. It emits `emitAgentsUpdated`, skips the write when the name has not moved, and never touches the local agent id, which is minted once and whose recomputation would strand every session, assignment and project membership keyed on it.

**Measured, and stronger than expected: the neutral name cannot overwrite a real one.** `readA2aShareCardBody` refuses a card whose display name is empty, so an emptied card reports `fetched: false` and the rename is declined. There is no "the other operator cleared their name" path to act on; `A2A_NEUTRAL_SHARE_NAME` only ever arrives at registration, where it is the honest fallback for a peer that could not be read. A test written on the opposite assumption failed, and the reader was right.

## Eight surfaces drew a roster row and said nothing about whose agent it was

`pages/AgentDetail`, `components/dashboard/AgentRow`, `pages/Index` (both pickers), `components/chat/AgentSlider`'s `MemberDetail` (shared with the team map), `ChatHeaderControls`' facts panel, `pages/ActiveAgents`, and the project picker. All now ask `isRemoteAgent` and draw the one `RemoteAgentBadge`.

The project picker could not have asked: `ContextConnectionAgentItem` carried no execution kind while membership is the ONE thing a person may change about an imported agent (the ruling that the local receiver puts it wherever it likes). The field is joined in `context-connections/default-service.ts`'s `listAgents` from `resolveAgentExecutionKind` on the agent's own entry -- the canon resolver the roster itself uses -- behind the dynamic imports that file already uses.

Two surfaces stay unbadged with the fact that would have to change first, asserted to still be gaps in `ui/src/test/a2a-remote-badge-surfaces.test.tsx`: a subagent cannot be remote until delegation to another installation exists, and the sidebar renders a name as a nav-label suffix with no decision attached.

**Fork and Stop were checked and left alone.** `chat.stop` calls `cancelA2aDirectChatTurns` before the local branch precisely because a remote turn has nothing local to abort; `chat.fork` is a transcript operation on the local session file gating only on ACP. Hiding a control that works is worse than showing it.

The three chat pairing cards had lost their badge: `ShareCard` stopped drawing one unconditionally and `A2aPairCard` passed no direction, so import notices went unmarked rather than only export ones. `readA2aPairCardDirection` validates against `A2A_GRANT_DIRECTIONS` because the value is stored data.

## The shipped guidance

`runtime/assets/skills/agent-sharing/SKILL.md`, reached by one bullet in `nano-common-router`. Reached by the force-loaded router and NOT hinted: `skills-hint-redundancy.test.ts` refuses a skill that is both, and a catalogue row costs every agent on every turn.

It advertises only what works. The open ROUTE is not on main, so it says the record is made, the address is returned, and nothing answers at it yet, and says not to put it on a website. Teammate use of a shared agent, files between instances, and changing a shared agent's model from here are one line apiece.

`platform-tests/unit/a2a-sharing-skill.test.ts` pins the prose against the contract: every `A2A_MANAGEMENT_TOOL_ACTIONS` entry is named, no action the tool lacks is named, and each disclaimer is asserted to still be a disclaimer, so a landing feature deletes a named line. Prose is not generated from the contract, so the contract checks the prose.

## Two reds on main this lane found

- `pnpm lint:wire:header-names` fails on a clean tree: `src/a2a/files/content-contract.ts:158,160,162`, the three `x-player-one-a2a-*` header names.
- `pnpm lint:paths:comparison-centralised` fails on a clean tree: `a2a/http/{protocol-route,share-route}.ts` and `a2a/profile/avatar-route.ts`, three `startsWith` containment sites.

Both confirmed against a stashed tree, neither fixed: they belong to lanes still editing those files. A third, `ui/src/test/a2a-remote-agent-controls.test.ts` asserting three human-only RPC methods where the open-by-default change made it four, was fixed in `bb1c0a111`.

**A testing trap worth the round's attention.** The first run of those two lints piped output through `tail`, so `echo "RC=$?"` captured `tail`'s exit code and both reported zero. `TESTING.md` already requires exit codes from markers and never through a pipe; this is the failure mode it exists for, and it produced a confident green on two genuinely failing guards.

## Current retrieval

- an internal note
- an internal note
