---
created: 2026-05-19
updated: 2026-08-01
---
# `save_memory`

`save_memory` is a routing guide for Memory Spaces. Its only direct-write route is for skill notes.

## Contract

For Memory Spaces, `save_memory({ target_slug })` returns the guarded Workspace target, audience, complete short `SUMMARY.md` description (with a legacy purpose fallback), `READ.md` and `WRITE.md`. `READ.md` confirms whether the knowledge belongs in that Space. `WRITE.md` gives the permitted inbox or library intake path and the requirements for a self-contained, retrievable note, including any writer-facing cross-reference or safety rule. Neither contract exposes Engram's internal taxonomy. The agent then writes through the guarded Workspace tools; `save_memory` does not pick a filename or write Memory Space content itself. An unchanged repeat of the same Space guide inside one conversation returns a short reuse notice rather than the complete guide (see [Guide deduplication](#guide-deduplication)).

Calling `save_memory({})` answers where to save and how (since 2026-11-15, the memory provider design's save router): the memory systems in use, each once with how to save there, then every writable Memory Space, most specific first, with its description, when to use it and its system. It returns the full guide when only one writable Space exists and it is the project's own. The guarded Workspace target is no longer listed under every Space; it comes with `save_memory({ target_slug })`.

The one direct side-effect mode that remains:

- `save_memory({ skill, lesson })` appends future-facing guidance that could belong in that skill's body: a reusable correction, missing step, constraint, edge case, workaround or better method. The lesson distils an incident rather than recording the run; task history and independently durable user or project facts keep their own records or use a Memory Space. Omit `scope` normally: a project-owned skill writes to the NOTES.md in its project bundle, while every other skill uses shared notes under `~/.1p/custom-skills/<skill>/NOTES.md`. Use `scope: "agent"` only for private skill guidance in the caller's workspace. `scope: "project"` is valid only when the active project owns the resolved skill. Lower-scope note folders are created on demand and never write beside a deploy-managed SKILL.md. Dedup checks the applicable homes. Sandboxed agents remain fully refused on this route.

A `target_slug` that names no Space it may write is refused (`runtime/src/agents/memory/save-memory.ts`). A connected memory, such as a repository space, takes a save under one rule, `connectedSaveVerdict` in `runtime/src/memory-providers/accounts/save-rule.ts`: linked to the project, a project above or every project; kept by a provider that takes saves; linked `manage` unless it is a repository space (whose writers push to the repository, so `use` is enough); and its account not waiting to be picked. `connectedSaveMemories` offers a memory by that rule, and the refusal reads the same verdict, so the reason is never a second copy of it (T-179ebcb758ad, PR #223, 2026-11-24):

- `write_access_denied` -- an instance Space the caller may only use, or a connected memory it can see that the rule keeps out, named by its ref with the rule's reason: its provider takes no saves, it is linked only as Use, or its account waits to be picked. Before #223 the connected case answered `system_not_found` under its source's old `manual-fold:<uuid>` slug.
- `system_not_found` -- a name that is nothing here, quoted as given, with the Spaces and connected memories the caller may write listed by ref. A connected memory the caller cannot see (not linked to its project or every project, or asked from a sandbox, with no agent identity, or when the links cannot be read) gets exactly this answer, byte for byte, so nothing tells a real name from a made-up one (review of #223).
- `no_writable_systems` -- `save_memory({})` with nothing writable.

A bare `save_memory({ lesson })` with no `skill` or `target_slug` is **refused** -- the v1 workspace-local Engram core fallback was dropped (commit `8c77ee4b`, 2026-05-19). It returns the list of writable systems so the agent picks a destination instead of silently writing to a workspace Engram.

The tool is `runtime/src/agents/memory/save-memory.ts` (it keeps the skill-notes route, because the refusal census reads coded errors per agent-tool file); where a save may go is `runtime/src/memory-save/route.ts`; the instance's how line, a Space's guide and its guarded target are in `runtime/src/memory-providers/fold-community/`. It is registered in `plugin/src/register-agent-tools.ts` as `createSaveMemoryTool(ctx.workspaceDir, workspaceCallerContext(ctx))`.

## Guide deduplication

Repeated guidance was wasting model context. The observed sequence was a bare discovery call that, with exactly one writable Memory Space, returned that Space's complete guide, followed by an explicit `target_slug` request for the same slug returning the identical complete guide again. Deduplication removes the repeat without weakening any safety or contract text.

`renderSingleSystemGuideForConversation` hashes the fully rendered guide with SHA-256 and stores the fingerprint under the key `JSON.stringify([sessionId, agentId ?? "", slug])`. On an unchanged repeat it returns a small object instead of the guide:

```json
{ "status": "unchanged", "target_slug": "<slug>", "message": "... call save_memory({ target_slug: \"<slug>\", refresh: true }) ..." }
```

Because the guide is hashed after rendering, any change to the contract files, `SUMMARY.md` description or purpose fallback, audience, write-scope label or guarded Workspace target changes the fingerprint and the complete guide is returned again. `refresh: true` (a Memory-Spaces-only parameter) forces the complete guide when the earlier one has fallen out of model context.

Boundaries worth remembering:

- The cache lives on `globalThis.__saveMemoryGuideCache`, so it is process-local and survives the per-turn recreation of the tool instance. That is why a repeat through a freshly created `createSaveMemoryTool` still dedups.
- Callers with no `sessionId` are never cached: the tool returns the guide unconditionally, which preserves the previous behaviour for any caller the gateway does not identify.
- `/new` and `/reset` mint a new ephemeral conversation UUID, so a new conversation always gets the complete guide.
- The only bound is `MEMORY_GUIDE_CACHE_MAX_ENTRIES = 1_000`. Pruning evicts the oldest insertion-ordered key. **There is no time-based expiry**: within a conversation the reuse notice holds for as long as the process lives and the guide is unchanged.

Plumbing: `WorkspaceCallerContext` in `runtime/src/workspaces/access.ts` carries `sessionId` (documented in the type as the ephemeral conversation UUID regenerated on `/new` and `/reset`), and `workspaceCallerContext()` in `plugin/src/register-agent-tools.ts` retains it from the tool-factory context. The gateway already supplied `sessionId` to plugin tool factories, so no gateway change was needed.

### Superseded: 30-minute guide TTL

The first dedup implementation (`20a24c08c`, 2026-07-22 13:59) stored `{ fingerprint, servedAt }` with `MEMORY_GUIDE_CACHE_TTL_MS = 30 * 60 * 1000` and expired entries on every prune. That TTL was removed the same evening in `dc9bd545a` (2026-07-22 23:10). Cache entries now hold only a fingerprint, `pruneMemoryGuideCache()` takes no argument, and the cap is the sole eviction rule. Treat any "unchanged repeat within 30 minutes" wording as history.

## Skill-note scope routing

Scope follows the **resolved skill's ownership**, not the project attached to the chat. The default is `resolved.projectId ? "project" : "shared"`, so agents should omit `scope` unless they deliberately want a private workspace note. `scope: "project"` cannot create a project overlay for a shared or global skill; if a skill should become project-specific, create or copy it into the project first and then save against the project-owned copy.

The refusals on this route, all from `runtime/src/agents/memory/save-memory.ts`:

- `project_skill_scope_required` -- the skill belongs to this project but a non-project scope was passed. Its notes must stay in the project bundle.
- `project_skill_required` -- `scope: "project"` was passed for a skill that resolves outside this project.
- `project_skill_resolution_failed` -- project ownership could not be verified safely. `resolveSkillWithContext` is called with `{ failClosedOnProjectError: true }` (added `dc9bd545a`, 2026-07-22), so a broken or unloaded project skill produces no note at all rather than a silent shared write.
- `invalid_scope`, `no_workspace` (agent scope with no workspace), `skill_not_found`, `conflicting_targets` (`skill` plus `target_slug`), `nothing_to_save`, `invalid_lesson` (over 1,200 chars).
- `sandbox_forbidden` -- sandboxed agents are refused outright; their channels are `suggestion_record` and the access-gated `target_slug` route.

The guidance surfaces were aligned with this in the same change: the full and nano memory skills (`plugin/skills/agent-memory/SKILL.md`, `plugin/skills/nano-saving-memory/SKILL.md`), the tool schema's `scope` description, the error recovery text and the failure reminders in `runtime/src/agents/memory/turn-failures.ts`. The reminder previously described `save_memory` as the "project-local fallback", which actively encouraged the wrong scope; `TOOL_FAILURE_INLINE_HINT`, `TOOL_SUCCESS_AFTER_FAILURE_HINT` and `buildFailuresWarning` now say to use `save_memory({ skill, lesson })` with scope omitted so the resolved skill's ownership picks the destination.

## Test isolation

The instance-shared custom-skills directory is a deliberate HOME-relative exception: `resolvePlayerOneCustomSkillsDir()` in `runtime/src/canon/paths.ts` (the plugin's `getCustomSkillsDir()` on the `player-one-paths` seam) returns `~/.openclaw/custom-skills` and is **not** redirected by `OPENCLAW_STATE_DIR`, which only covers the config file and runtime state. A unit test that exercises shared skill-note writes must mock the module:

```ts
vi.mock("player-one/plugin-sdk/player-one-paths", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCustomSkillsDir: () => testPaths.customSkillsDir,
}));
```

Without that mock a fixed-name test writes into the developer's live shared notes, and the next run returns `duplicate_lesson_recent` (from `appendSkillNote` in `runtime/src/agents/skills/notes.ts`) instead of the expected first save. `tests/unit/project-skill-notes.test.ts` now points the mock at a per-test temp dir and sets `PLAYER_ONE_STATE_DIR` separately; the accidental local fixture created while discovering this was removed.

## Compliance Trap

Agents tend to reach for the shortest call: `save_memory({ lesson })`. That bare form is refused, so the agent must call `save_memory({})` or `save_memory({ target_slug })`, use `READ.md` to confirm the fit, follow `WRITE.md` for intake and note guidance, and write the file through the guarded Workspace target. Skills that teach memory writes should show the guide call and explicit file write, not obsolete `{ content, target_slug }` examples.

The scope equivalent is an agent forcing `scope: "project"` because the chat has a project attached, for a skill that resolved outside it. The correct response to that refusal is to retry with `scope` omitted, not to hunt for a scope that will be accepted.

## Verification

Focused plugin tests cover same-conversation reuse across newly created tool instances, contract-change invalidation, explicit refresh, new-conversation isolation, invalid project scope for a non-project skill, and a successful retry with omitted scope:

```
npm --prefix tests run test:unit -- save-memory-workspace-target.test.ts project-skill-notes.test.ts
runtime/node_modules/.bin/tsgo -p plugin/tsconfig.json
```

## Related

[[memory-systems]] -- the Memory Space registry and access model behind the guide routes.
[[skill-notes-channel]] -- the operator decision that created the two-home skill-note model.
[[memory-framework]], [[conversation-memory-reminder]] -- the surrounding saving-memory policy and the reminders that drive agents here.

## History

- 2026-05-19: `save_memory` became guide-first for memory systems and direct-write only for skill notes / core fallback.
- 2026-05-19 (later): the workspace-local Engram core fallback was dropped entirely (`8c77ee4b`); a bare `{ lesson }` is now refused, not written.
- 2026-05-20: Settings gained `memory_write_skill` for compatibility with established Memory Space styles; the current runtime preserves but ignores this superseded field.
- 2026-07-02: Skill notes moved to the two-home model (`scope: "shared" | "agent"`, shared default); writes next to the resolved skill dir stopped. See `decisions/skill-notes-channel.md`.
- 2026-07-14: Project-owned skills gained a project-bundle notes home; project ownership now requires project scope and non-project skills cannot opt into it.
- 2026-07-22: The Memory Space guide now gives READ and WRITE distinct agent-facing roles. Engram owns internal taxonomy through its prompt, tree and NOTES rather than exposing it through either contract.
- 2026-07-22: Memory Space guides are deduplicated per conversation and slug by rendered-guide fingerprint (`20a24c08c`), with `refresh: true` to force the complete guide. Skill-note scope was restated across the skills, schema and failure reminders as ownership-driven, and project resolution became fail-closed (`dc9bd545a`). Full detail in an internal note.
- 2026-07-24: Recorded during triage that the dedup TTL was already gone. The 30-minute expiry shipped and was removed on the same day (`dc9bd545a`); the live cache is fingerprint-only with a 1,000-entry cap and no time-based expiry.
- 2026-08-01: The skill-note contract was narrowed to future-use skill guidance rather than run or task history.
