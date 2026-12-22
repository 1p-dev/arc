> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# UI cards: the card registry, ui_templates, ui_quicklist and the context_search strand (lane cards-registry)

Date: 2026-10-08. Branch `lane/cards-registry` from `sdui-stage1` at `cd67f0728`; commits `01b976f11`, `72fee2ebd`, `b90ddd5ba`, `89957aaa9`, and the status commit `16004e97c`. Lane plan and full status: an internal plan. Design: an internal plan ("The quick-access list", "The registry"), DECISIONS 12, 13, 14, 22.

## What exists now

The card registry lives in 1p.db: `ui_templates` (items, `project_id` null is global), `ui_template_versions` (immutable by a `BEFORE UPDATE` trigger), `ui_template_dependencies` (reserved for the change feed, empty), `ui_templates_fts` (FTS5 kept by triggers on `ui_templates`) and `ui_quicklists` (immutable list versions per scope). The DDL's one owner is `runtime/src/ui-cards/registry/schema.ts`; the migration is `runtime/src/migrations/2026-10-08-ui-templates-registry.ts` (kind `schema`, introduced 0.3.287). Project rows reference `projects(id) ON DELETE CASCADE`, which is how a per-project table joins the project-delete transaction: `deleteProject` deletes the `projects` row inside `BEGIN IMMEDIATE` with foreign keys on, and SQLite fires the child tables' delete triggers on a cascade, so the FTS rows go too.

At boot `installUiCardsAtBoot` (`runtime/src/ui-cards/boot.ts`) installs the registry first (`runtime/src/ui-cards/registry/boot.ts`): the template assets become global read-only `builtin` rows, versioned by a sha256 of their content with keys sorted, and the global quick list is seeded with the canon's default ten. `ui_show { template }` then resolves the name in the chat's project through `createRegistryExpander` (`registry/expand.ts`): a project's row shadows the global one with the same slug; a built-in expands as before; a saved preset (`base_template`) expands through its built-in with the saved defaults; any other saved row is its stored spec filled from the data. `templates/index.ts`'s `listTemplates()` is unchanged and is now the registry's input; the prompt's quick list comes from `createQuickListSource` (`registry/quick-list.ts`), which answers the project's templates and the project's own row order, else the global one.

Tools: `ui_templates { action: search | get | save | archive }` and `ui_quicklist { action: get | set }` (`runtime/src/agents/tools/ui-templates.ts`, `ui-quicklist.ts`), both in `TOOLS_COMMUNICATION`, never in `SANDBOX_BUILTINS`. Save and archive: main and chat agents (main, or a web-chat turn in a chat of the agent's own; never a `subagent:` helper or worker, a schedule, a flow run, an A2A chat, a coding harness or a sandboxed run), in the chat's own project only; save takes `fromUiId` (a card this session or this agent showed in this project), strips every `persist` block, stores the notes with the owning agent. `ui_quicklist` is main only; set checks the canon's caps and the renderer's own row-fit check (`quickListRowProblem` in `agents/prompt/ui-cards-section.ts`), appends a project version and tells the operator through `notifyOperator`; global changes are refused in stage 1.

`context_search` has a `ui_templates` strand (`runtime/src/search/context-search-ui-templates.ts`): the registry registers its search into a `Symbol.for` slot at install, so the search modules import nothing from the cards stack. On by default in ranked mode (cap 5, in the tools bucket, a `card` candidate kind); off in raw mode unless `providers.ui_templates` is set.

## Things a future agent must not rediscover

- A per-run tool factory that returns null before the boot install hides the tool from the core registrar's probe (`installCoreAgentTools` calls every factory with a stub context to record the name): no catalogue entry for `tools_search`, and no dedupe key, so a second evaluation of `core-tools-install.ts` registers it again. A tool that is discovered rather than force-loaded must be built for the probe and read its runtime when it runs: `createUiTemplatesTool(ctx, resolveDeps)`.
- `platform-tests/unit/agent-tool-reachability-inventory.test.ts` reads tool names statically: every `api.registerTool` must call one imported `create*` factory whose body has `name:` set to a string literal or a module-level constant of that module. A spread of a shape object, or a wrapper with no `create` prefix, fails it at collection, which takes the whole suite down (zero tests, not one failure).
- On 2026-10-08 the doors lane's `uiShowToolFactory` and `uiUpdateToolFactory` break both of the above, so `core-tools-install.second-graph.test.ts` and the reachability inventory are red on `sdui-stage1`. Set those two lines aside and both suites pass with the registry's tools in.
- The backup census (`runtime/src/backup/census.ts`) owns every 1p.db table one by one, but its test opens 1p.db through `getPlayerOneDb()`, which runs only `migratePlayerOneDb`, so a table a migration creates is never seen by it. `ui_instances` and the five registry tables have no census entry, so a full backup does not carry saved templates.
- A FTS5 `bm25()` alias named `rank` collides with FTS5's hidden `rank` column in `ORDER BY`; name it something else (`match_rank`). Quote every word of free text (`"word"*`) before `MATCH`, or punctuation and words like `OR` and `NEAR` become syntax.
- A unique index over a nullable scope column needs `ifnull(project_id, '')`: plain `UNIQUE(project_id, slug)` lets two global rows share a slug, because NULLs are distinct.
- A file named `*.test-helpers.ts` is not a test file to the one-owner sweeps (`/\.test\.[cm]?[jt]sx?$/`), so a literal `"v0.9.1"` or `"player-one-chat@1"` in it fails `a2ui-chat-catalogue.one-owner.test.ts`; take them from the canon.
- `oxfmt` reflows a short object onto several lines; a scripted replace written against the one-line form afterwards silently misses. Assert that the old text is there before replacing.
- `ui_show { template: "user-prompt" }` with the default `skippable: true` was refused on 2026-10-08 (`"skip" is not an action of this card`); the composer lane was fixing it.

## Verification recipe

From `runtime/`, under `scripts/lock.sh run test-runner "<who> <what>" --`:

```
pnpm typecheck
./node_modules/.bin/vitest run --maxWorkers=1 src/ui-cards/registry src/agents/tools/ui-templates.test.ts src/agents/tools/ui-quicklist.test.ts src/migrations/2026-10-08-ui-templates-registry.test.ts src/search/context-search-ui-templates.test.ts src/search src/agents/prompt/ui-cards-section.test.ts src/ui-cards/boot.test.ts src/plugin-sdk/plugin-graph-budget.test.ts
```

The registry's tests open 1p.db with `openRegistryTestDb()` (`registry/registry.test-helpers.ts`): in memory through `getPlayerOneDb()` and the two card migrations through the real runner (`claimGatewayProcessOwnership` around `runPlayerOneMigrations`).

## Open

The rebuild replays a saved template at its current version (`ExpandContext` has no version); the `card` kind's ranker line and cap want the operator's look; global list changes, promotion to global and the dependencies table are later stages.

## Current retrieval

- an internal note
- an internal note
