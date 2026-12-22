# Repository spaces lane (2026-11-20)

Lane 2b, `arc/repository-spaces`, based on `arc/memory-space-registry` at be82be70c8. Builds the third kind of memory space from an internal plan ("Three kinds", "Attached, and searched automatically", "Saving to a repository space"), on Frank's rulings for the lane (2026-11-20). The parallel lane 2a (`arc/memory-search-refs`) owns descriptions, refs, the MCP memory tools and the shape of `save_memory`'s answer.

## Rulings (Frank, 2026-11-20)

1. A repository space is a Fold Community project that indexes a git repository, linked as a memory space, recorded as kind `repository` with its repository facts (`remote_owner`, `remote_repo`, `remote_branch` from Fold's project listing). Its Fold project is adopted: never created, renamed or deleted from here. A plain Fold source already reaching it refuses the link with the step that clears it. Engram never sleeps it.
2. It attaches as searched only when named, by default; the operator can switch it to automatic per project.
3. Writers file their own notes, by the `repository-memory` platform skill; the repository kind has a save entry naming the repository and branch.
4. `fold`, `fold-space`, `fold-source` and `manual-fold` are refused as slugs for new Memory Spaces only.
5. `context_connections` inspect names the project above that set a row's named-only search, and the Knowledge page disables "Search automatically" naming it.
6. Every refusal: a stable code, one sentence of what was tried, the next step with a concrete value, raw input quoted.

## Design as built

- Facts: `memory-providers/repository-facts.ts` (`RepositoryFacts { owner, repo, branch: string | null }`, `readRepositoryFacts`) reads Fold's `remote_*` strictly, ASCII only: an owner (GitLab group paths with `/`) or name that fails is no repository; a branch that fails is null, and the save line says "the branch its Fold Community project indexes". `fold-community/spaces.ts` puts `repository` on the listed `AccountSpace`.
- Registry: `memory-space-registry/kinds.ts` (import-free, so `backup/census.ts` imports it): `MEMORY_SPACE_KINDS` gains `repository`, `ACCOUNT_MEMORY_SPACE_KINDS` = connected and repository, `isAccountMemorySpaceKind`, `ACCOUNT_MEMORY_SPACE_KINDS_SQL`. Column `repository_json` (CREATE plus ALTER-if-missing; no schema version bump, since `memory_spaces` ships in the same release). `registry.ts`: `ConnectedMemorySpace = FoldConnectedMemorySpace | RepositoryMemorySpace`, the latter with `repository`. Every `kind === "connected"` check that meant "connected from an account" now takes both (claims, linkable, restore, census, connect-places, context_connections' owner-only rule, requireConnectedMemory). A reconnect that cannot read the facts keeps them (COALESCE); a plain row whose project now lists a repository becomes one.
- Connect: `connectMemory` lists the space once (held where the provider reports it, and repository), so the tool and the pages make the same kind. The takes-saves check moved from `cleanPlaces` into the cap (`access-cap.ts`), which lets a repository space take `manage`.
- Named by default: `memory-space-registry/repository-search.ts`, called by the attach path for each link it makes new (`setProjectMemoryAccess`, `setMemorySpaceProjects`) and, for every project, on every top-level project (`setGlobalMemoryAccess` newly enabled). An existing link's setting is never set back.
- Save entry: `memory-space-registry/repository-save.ts` (`repositorySaveSystem`, id `repository:<owner>/<repo>@<branch>`, outside: true, `how` names the skill, the repository and the branch). The one-line call is in 2a's `accounts/connected.ts` `connectedSaveMemories`.
- Reserved slugs: `canon/memory-space-reserved-slugs.ts` (derived: the three legacy prefixes without their colon, and the ref schemes that name no server, which is `fold-space`), `knowledge/memory-space-reserved-slug.ts` (`reservedSlugRefusal`, code `memory_space_slug_reserved`, registered in `agents/tools/tool-refusal.ts`), asked by `memory_system_create`, `memory_system_register` and `memory_systems.register` only.
- Inspect: `projects/knowledge-inheritance.ts` `readNamedAboveItems`; `context_connections` dep `listNamedAbove`; rows carry `searchModeFrom { projectId, projectName }`.
- UI: `memoryKindLabel` ("Repository"), `repositoryKeptAt`, `repositoryLeavesLine`, `REPOSITORY_SEARCH_LINE`, `spaceSaveFacts` in `ui/src/lib/memory-providers.ts`; SearchModeSelect disables Search automatically with the project's name.

## Progress

- M1 (4d8bbd10b2): runtime. runner-b: tsgo red on three test types; runtime batch 31/32 files (the reserved-slug fixture's access.json lacked its `*` row); agents batch red on the coded-error census (an indirect `reserved.code`); gateway 4/4; platform 9/10 (the context_connections description byte pin).
- M1b (5087f5f207): those fixed; the code is a literal registered in `tool-refusal.ts`; the description pin 2615 -> 2721.
- M2 (122be67106): UI, the `repository-memory` skill, memory-providers (back under the 12,000-byte guide cap at 11,950 bytes), memory-router, memory-system, ui-memories, ui-projects, context-sources, the subsystem doc.
- M2 checks: runner-b on 122be67106: tsgo green, skills index builder green, the fixed runtime files (5), the agents census and guide-size files (3) and the platform files (3) green. runner-3: UI batch 13 files, one red (the disabled-option case queried a trigger the open list hides), eslint and typecheck green; fixed in df8f310a7d and 4d3bfd18f8 (the row's setting is read before the list opens), then green on runner-3 (2 files, eslint, typecheck).
- check-landing on runner-a at 2d3d1a2ed3 (44 paths): boundaries, plugin-sdk-dts, runtime whole-tree (182 s) and platform whole-tree (231 s) green; lint red on one `unicorn(no-array-sort)` in the reserved-slug test, fixed in ccc1aaf0e7, and the type-aware lint step re-run alone on runner-3: 0 errors (65 warnings, the touched files' older `any`). oxfmt --check clean on the 36 changed runtime files.

## For the merge with lane 2a

- `memory-providers/accounts/connected.ts` (2a's): the view gains `kind` and `repository`, `takesSaves` is true for a repository space, `requireConnectedMemory` takes either account kind, and `connectedSaveMemories` calls `repositorySaveSystem(memory) ?? memoryProvider(memory.provider).save`.
- `context-connections/default-service.ts` `listMemories`: `kind: space.kind` (2a rewrites the description beside it).
- `memory-providers/SKILL.md` is at 11,950 of 12,000 guide bytes.
- `player-one-db/memory-spaces-schema.ts`: `repository_json` in the CREATE and an ALTER-if-missing; 2a's description columns sit beside it.
- 2a's refs and MCP list read `RepositoryMemorySpace.repository` from `memory-space-registry/registry.ts`.

## Open

- In every project, a repository space is set named on the top-level projects that exist when it is attached; a top-level project made later searches it automatically until switched. The alternative is a search-side default for an every-project repository link (2a's search code) or a stored every-project search setting.
- A connect whose listing cannot be read stores a repository project as a plain connected one (searched automatically, use only) until it is connected again with the listing answering.
- The feature hands repository facts from a Fold server to an agent that runs git: it wants the adversarial review AGENTS.md asks for before merge. Hostile facts are refused by `readRepositoryFacts` and tested (`spaces.repository.test.ts`, restore cases).

## Gotchas

- A Radix Select kept open on a disabled item hides the rest of the page from the accessibility tree, and a `getByRole("combobox", { hidden: true })` still did not find the trigger in jsdom: read the trigger before opening the list.
- `memory-providers/SKILL.md` is a guide (`guides: [memory_accounts]`) and must stay under `GUIDE_MAX_BYTES` (12,000); it is at 11,950 after the repository section, so 2a's edits there need trimming of their own.
- The context_connections tool description is byte-pinned in `platform-tests/unit/context-connections.test.ts`; a new sentence moves the pin.
- A code handed to a tool's `err` through a variable (`reserved.code`) fails the coded-error census (`tool-refusal.platform-codes.test.ts`, "resolves every code a producer passes indirectly"): pass the literal and register it in `agents/tools/tool-refusal.ts`.
- A fixture `access.json` needs its `*` row, or `registerMemorySystem` refuses it.
