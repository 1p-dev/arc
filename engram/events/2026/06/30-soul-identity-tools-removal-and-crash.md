# SOUL/IDENTITY/TOOLS removal — the gateway crash + the IDENTITY back-out (2026-06-30)

Removing the deprecated `SOUL.md` / `TOOLS.md` / `IDENTITY.md` workspace-file
placeholders. Two hard lessons; one feature turned out not to be dead. Migration
instructions + full file list: an internal note.

## The crash (a real outage on dev-host)

Commit `1fe42fb2` removed the SOUL/TOOLS/IDENTITY **seeds** in
`runtime ensureAgentWorkspace` (`agents/workspace.ts`) but left **dangling
`soulPath` / `toolsPath` / `identityPath` references** — the function still used
those vars in its early-return object, `templatePaths`, the legacy-migration
`fs.readFile(identityPath)`, and the final return. Result:
`errorCode=UNAVAILABLE errorMessage=ReferenceError: soulPath is not defined`
on **every agent run, every agent** — chat sends silently went nowhere.

**Root cause of MY miss:** I verified Player One with `node scripts/tsdown-build.mjs`
(the **esbuild** build — NO type-check), which compiled the dangling ref fine.
A real type-check would have caught it instantly.

**THE LESSON (load-bearing):** after removing any symbol from Player One, run
esbuild build ≠ typecheck. The plugin has the same trap (its build is esbuild too;
type-check via `node ../runtime/node_modules/typescript/bin/tsc -p tsconfig.json`).
The pre-existing Player One test errors (~10 `TS2352`/`TS2741` fetch-mock noise) are
unrelated — filter them out, don't let them mask a real error.

**Fix:** `c49a48bd` — removed ALL the dangling refs properly (the legacy-migration
heuristic drops the `identityContent` signal; USER.md-edit + user-content indicators
remain), tsc-verified clean, deployed, **verified: 0 ReferenceErrors, runs complete.**

## SOUL/TOOLS cleanup (`a8878277`, deployed)

Added `DEFAULT_ROLE_FILENAME` (ROLE/SENTRY both have consts now); dropped the dead
SOUL/TOOLS sandbox copy-entries. KEPT the `DEFAULT_SOUL_FILENAME`/`DEFAULT_TOOLS_FILENAME`
consts + type-union entries on purpose — the workspace.ts comment says they're kept
for tests/fixtures back-compat (runtime already doesn't load them).

## IDENTITY.md is NOT dead — attempt #1 BACKED OUT, attempt #2 SHIPPED

Operator believed IDENTITY.md was unused ("is it used? in the base prompt? no — get
rid of it"). **Confirmed: NOT in the base/system prompt.** BUT a full trace found it
IS the live persistence for an agent's **emoji/avatar**:
`gateway/server-methods/agents.ts` WRITES `- Name/Emoji/Avatar` to it; `identity-avatar.ts`
+ `assistant-identity.ts` READ it as a fallback after `openclaw.json` config identity;
plus the `set-identity` CLI command. Removing it as-is would break avatar/emoji editing
(unless that storage is first redirected to `config.identity`).

**Attempt #1 (backed out):** I had already edited ~8 files + deleted the parser/command/2
tests when I hit the `server-methods/agents.ts` WRITE. Rather than ship a feature-breaking
change under wrap-up pressure (and repeat the outage pattern), I **`git checkout HEAD -- `
backed out every IDENTITY edit + restored the deleted files** — the feature stayed intact.

**Second lesson:** "is X used?" needs a FULL trace (writers + readers + CLI + tests),
not just the prompt path. The assumed-dead file was a live storage mechanism.

## IDENTITY.md removal — SHIPPED with a storage redirect (`22fd798b`, 2026-07-01)

Attempt #2, done properly. The key move that made it safe: **redirect the storage
first, then remove.** `entry.identity.{name,emoji,avatar}` in `openclaw.json` is already
the authoritative store (`resolveAgentIdentity` reads it first; the UI rename +
`agent.avatar.upload` already write it), so IDENTITY.md was only ever a legacy fallback.

- `applyAgentConfig` now takes `emoji`/`avatar` → `entry.identity`; `agents.create` /
  `agents.update` route through it — the IDENTITY.md `appendFile` writes are gone.
- Deleted `identity-file.ts` + the `set-identity` command (+ their tests); dropped the
  read-fallbacks (`identity-avatar`, `assistant-identity`), the `buildAgentSummaries`
  `"identity"` source, `DEFAULT_IDENTITY_FILENAME` (const + union), the sandbox
  seed-copy + dev-seed entries, and the file-browser `BOOTSTRAP_FILE_NAMES` entries
  (also swept the now-orphaned SOUL/TOOLS entries + the dead `sanitizeIdentityLine`).
- Verified per the lesson above: `tsc` clean (only the ~10 pre-existing `preconnect`
  fetch-mock TS2352/TS2741 noise), affected vitest files pass, esbuild bundle builds.

**Verified live on dev-host:** deployed via `deploy-remote.sh dev-host gateway main` (build-info
commit == `22fd798b`, `sanitizeIdentityLine` gone from dist), gateway active with 0
journal errors, `agents.list` resolves every agent's name/emoji/avatar from config, and
a real passthrough agent run replies `OK` — no ReferenceError, avatar/emoji editing
intact via config.

**Still open (documented follow-up in an internal note):** the
`DEFAULT_SOUL_FILENAME`/`DEFAULT_TOOLS_FILENAME` consts + union entries (now fully
orphaned) and the **live SOUL.md-persona prompt** in `system-prompt.ts` (:576/:581 —
"embody SOUL.md") + the TOOLS.md guidance text. Left deliberately: removing the SOUL
persona is a behavior change, not a bug fix. A few stale doc/template strings also
remain (`bootstrap-templates/IDENTITY.dev.md` orphan, `AGENTS.dev.md` line, `HOOK.md`
list, a `run.test-harness.ts` mock) — cosmetic, harmless.

## State

Deployed + confirmed working on dev-host: the crash fix, the SOUL/TOOLS cleanup, and the
**full IDENTITY.md removal** (`22fd798b`). Agent identity now lives ONLY in
`openclaw.json` `config.identity` — no workspace-file fallback. The unified-creation
forge work (the "main plan") is being continued by a separate agent.
