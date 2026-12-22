> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# UI cards: the nano layer and the per-session quick list in the prompt (lane cards-prompt)

Date: 2026-10-07 to 2026-10-08. Branch `lane/cards-prompt`, rebased on `sdui-stage1`. Build plan: an internal plan (seam S9). Lane plan and status: an internal plan. Governing ruling: nothing volatile in the cached prompt (2026-09-11, an internal note), and DECISIONS 13 (the quick list is frozen per chat).

## What exists now

An agent that holds `ui_show` in any tool tier (force-loaded, hinted or discoverable), and is not sandboxed, gets a `## Cards` section in the terminal block (`appendFinalSystemContext`), right after the `## Available Tools` table: four lines of nano layer naming `ui_show`, the quick list and the `ui-cards` skill, then `### Quick list`, a table of template, use-for and data shape, and an `Also by name:` line for the rest. Every other agent gets nothing, and nothing is read for it. Code: `runtime/src/agents/prompt/ui-cards-section.ts`, called once per build from `builder-hook.ts`. It rides the custom final context, the legacy ordinary return and the legacy orchestration return; the custom base text and the suppressed prompt carry none of it.

The rows come from a source registered at boot with `registerQuickListTemplateSource(listTemplates)` (the `registerOperatorCardFacts` pattern, a `resolveGlobalSingleton`). The section does not import the template store. With no source registered the agent gets the nano layer alone.

The caps have one owner, `runtime/src/canon/ui-cards-quick-list.ts`: ten rows, a row's content (name plus use-for plus data shape, measured after whitespace is collapsed and a pipe escaped) at most 160 characters, a name at most 24 and a lower-case slug, sixteen names on the closing line, the default ten of TEMPLATES.md (`choice-cards`, `form`, `confirm`, `status`, `results`, `items`, `compare`, `places`, `schedule`, `steps`) in that order, and `user-prompt` never listed. The rows follow the canon's order whatever order the source uses; the closing line is sorted by name.

## The frozen snapshot: where and how

The rendered list is pinned on the session's own entry in the session store (the entry's JSON document in sessions.db) as `uiQuickList: { text, sessionId, compactionCount, projectId }`, written through `SessionStore.update` (the partial-update path). A build reuses `text` while the stamp matches the entry's `sessionId`, its `compactionCount` and `getSessionProjectId(sessionKey)`. A new session, a compaction or a project move fails the match, and that build renders and pins the current list. The design keys on the stamp instead of clearing the pin at those events, so no reset, compaction or project-move code needs to know about it, and an older pin written back by a stale full-entry write is just a pin whose stamp does not match.

- A source that throws pins nothing; the turn gets the nano layer, and the next turn tries again. An empty list is pinned as the session's list.
- A session with no entry gets the current list rendered live, unpinned.
- `compactionCount` is persisted when a run ends (`agents/command/session-store.ts`), so an automatic compaction in the middle of a run advances the pin on the next turn.
- `merge-load-state.ts`'s `LIVE_ROW_OWNS` does not list `uiQuickList` (not this lane's file). A run's end-of-turn full-snapshot write can put an older pin back; the stamp then fails and the next build re-renders, which only changes bytes if the list changed in between.

## Gotchas a future agent must not rediscover

- The renderer never clips. A row over the cap, or with an empty use-for or data shape, moves to the closing line (still usable by name) and warns. A clipped description reads as a whole one (`infra/truncate-for-model.ts`).
- Template text is written by somebody, and it lands in every holder's system prompt. Each cell is one line: whitespace collapsed, control and invisible format characters (`\p{Cc}`, `\p{Cf}`, bidi overrides included) and backticks removed, a pipe escaped. A name that is not a slug is left out altogether.
- The first per-cell caps (56 and 64) pushed both real built-ins out of the table: `choice-cards` (useFor 67, dataShape 76) and `confirm` (useFor 98). The templates lane had measured "about 160 per row" as the row's content, so the canon now caps that. The templates lane's `ui-cards/templates/index.test.ts` still restates 160 and the never-listed set instead of importing them; the numbers agree.
- `UI_SHOW_TOOL` is a copy of `UI_SHOW_TOOL_NAME` (`agents/tools/ui-show.ts`), pinned by a parity test: importing the tool module would pull the card engine into every turn's prompt build.
- Platform tests do not isolate the state dir (runtime tests do, through `test/setup.ts`). A platform test that reaches the real session store must `vi.stubEnv("PLAYER_ONE_STATE_DIR", <tmp>)` as well as `setSessionsDbPathForTests`, or the store's legacy migration reads the developer's own `sessions.json` for that agent.
- In `prompt-builder-bytes.test.ts` the loop warning is consumed by the first build of a test (`consumeNotFoundWarning`); a test comparing two builds must clear `state.notFoundWarning` first.

## Verification

`pnpm exec vitest run --config vitest.config.ts src/agents/prompt/ui-cards-section.test.ts src/canon/ui-cards-quick-list.one-owner.test.ts src/ui-cards/templates/index.test.ts src/plugin-sdk/plugin-graph-budget.test.ts` from `runtime/` (69 passed), `pnpm exec vitest run unit/prompt-builder-bytes.test.ts unit/progress-note-channel-skills.test.ts unit/prompt-builder-stability.test.ts unit/prompt-builder-surface.test.ts unit/hook-order.test.ts unit/agent-instructions-prompt.test.ts unit/work-router-surface.test.ts unit/prompt-hooks-registration.test.ts` from `platform-tests/` (146 passed, the bytes file rerun green after its fixture fix), `pnpm typecheck` in `runtime/` and `platform-tests/` clean. Mutants killed: the wiring dropped from the final context, the pin never reused, the stamp ignored, the sandbox gate removed.

## Current retrieval

- an internal note
- [UI cards: Cards prompt section, skills, steering and the fluency harness](../../../concepts/projects/ui-cards-teaching-and-steering.md)
- an internal note
