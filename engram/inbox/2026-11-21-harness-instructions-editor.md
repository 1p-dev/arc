# Instructions for every harness agent: an editor on the All agents page

Date: 21 Nov 2026. Harness agents round, lane K, the small step after step 2 (orchestrator: lane H added a shared `HARNESS-AGENTS.md`, "the best practices every harness session gets, skipped when blank", with no page to edit it).

## What it is

`HARNESS-AGENTS.md` sits in the state dir beside `ALL-AGENTS.md` and resolves the same way (`instructions/store.ts`, `resolveHarnessAgentsFilePath`). The hand-over reads it fresh and leaves it out when it is missing, empty or holds only comments (`agents/agent-harness/hand-over.ts`). A one-off step writes a short default once (`migrations/2026-11-21-harness-agents-practices.ts`); an edited, emptied or removed file stays as the operator left it.

## What changed

- **A third instruction scope, `harness`**, in the one store that owns the other two (`INSTRUCTION_SCOPES`, `instructionFileName`, `resolveInstructionFilePath`) and in `instructions.get` and `instructions.set` (`gateway/server-methods/agent-instructions.ts`). It names no project (a project id sent with it builds no path, pinned), takes the same 25,000-character limit and revision check, refuses a linked or hardlinked file like the site file, and **blank is fine**: a blank save removes the file, as for the other scopes.
- **The editor** is the shared `InstructionsEditor` (`ui/src/components/InstructionsEditor.tsx`, scope `harness`, with an `emptyText` for the empty state), as a second section on the All agents page (`ui/src/pages/agents/AllAgentsInstructions.tsx`) under **Instructions for every harness agent**, beside **Instructions for every agent**. The page never names a harness.
- **The agent equivalent is the site file's route.** An ordinary agent writes `ALL-AGENTS.md` directly at the path its prompt shows (the page's two methods are WRITE-scoped and the UI's); `HARNESS-AGENTS.md` is the file beside it, so an agent writes that one directly in the same folder, after telling the operator what it costs. The `ui-agents` skill says so, with the `ui-assistant-sitemap` and `web-ui-pages` rows; the All agents site-assist definition lists it and adds a review prompt. Doc: `docs/technical/runtime/prompt-assembly.md`.

## Tests

Runtime: `instructions/store.test.ts` and `gateway/server-methods/agent-instructions.test.ts` (path beside the site file, create, revision, blank removes, isolation from site and project files, a hostile project id, symlink and hardlink refused, over the limit). UI: `test/all-agents-harness-instructions.test.tsx` (the two sections, params, the revision, a blank save, the runtime's refusal kept with the draft).

## Curation follow-up

This was a focused capture during active work, not a complete memory reconciliation. The obvious related nodes are `engram/concepts/decisions/persistent-instruction-scopes.md`, lane H's an internal note and the shared-practices note in `engram/inbox/`. A later Sleep or inbox-processing run may find other affected nodes through its normal Fold-first reconciliation.
