---
date: 2026-11-17
kind: event
tags: [arc, protocol test 5b, teammate, move, reparent, tools_load, sessions.list, parentSessionKey, leadKeyOf, placement, dev-fake, fixture provider, not_placed, workspace_read_file, lines]
topic: Four small fixes from Arc protocol test 5b, and where each one lives
---

# Four small fixes from protocol test 5b (2026-11-17)

Commits: `31c91994ac` (teammate text), `b07c4bfa1c` (sessions.list parent), `8e672a70e9` (placement stubs and note), `933062f8ae` (workspace_read_file lines). Rolled to dev-host under the deploy-dev-host lock.

## What changed, and the gotchas

- **`teammate move` was never found.** The load message ("Now available: - teammate: ...") is the first sentence of the catalogue entry's description (`registry/catalog.ts`, the static mirror, or the registered tool's description once it records itself), cut at 137 characters when it runs past 140. So a clause late in a long sentence never shows. Both first sentences now name move and reparent, the tool's description has one short line each saying what it does and when to use it, and the judge summary (`registry/summaries/native-tools.ts`, 250 characters at most) says the same. Pins that follow a change to that text: the two snapshots `tool-registry-catalogue` and `tool-registry-advertised-list` in `platform-tests/unit/__snapshots__/`, the `teammate` row of `docs/technical/reference/tools.md`, and the 5,350-character budget in `teammate-tool.test.ts`.
- **sessions.list and the tree tool disagreed after a reparent.** The row's `parentSessionKey` is now `leadKeyOf(entry)`, so a moved session names its new manager and the `sessions.changed` events built from the row follow. `spawnedBy` stays as stored: who started the session, which a move does not change. Not done: the lifecycle `sessions.changed` frames of a subagent still name the registry's requester (`server.impl.ts` around the `event.parentSessionKey ?? sessionRow.parentSessionKey` lines, and `resolveSpawnerKey` in `server-chat.ts`), so right after a move those frames can still name the old manager. The UI uses the value only as a refetch trigger.
- **`among "any"` placed workers on `dev-fake-*` stubs.** `liveAgents().choosable` (`teams/placement/live-agents.ts`) now refuses a dev-fake agent id and an agent whose effective routed model is on a fixture provider (`canon/fixture-providers.ts`), in every scope and for the General fallback alike. Naming a stub with `agentId` skips placement and still starts it. It reads `resolveAgentEffectiveModelPrimary` once per candidate; the reviewer found it sync, cached and non-throwing. The not-placed note now offers a team named in `team` (any team of the project, not only the caller's) before the wider `among`, so `any` is last.
- **`workspace_read_file` has no line range.** It returns the whole file, or a reference and preview past the inline limit. A call naming `lines` (or `line_range`, `range`, `startLine`, `endLine`, `offset`, `limit`) is refused by the tool's own `prepareArguments` (`workspaces/tools/read-file-arguments.ts`) with the coded `invalid_argument` refusal, saying there is no range, what the tool takes, and that `workspace_search` finds a section. Not covered: Memory Spaces' own `workspace_read_file` in `engram/workspace-tools.ts`, which still gives the generic refusal.

## Method gotchas

- `git rebase --autosquash` does nothing without `-i`; the harness cannot open an editor, but `GIT_SEQUENCE_EDITOR=true git rebase -i --autosquash <base>` squashes the fixups with no interaction.
- To see what `oxfmt --check` wants, run `pnpm exec oxfmt <file> && git diff -- <file>` on a light runner (4 seconds); here it was one trailing blank line.
- oxfmt sorts imports (`experimentalSortImports`): a new import between `agent-registry.js` and `agent-scope.js` has to follow the alphabet.
