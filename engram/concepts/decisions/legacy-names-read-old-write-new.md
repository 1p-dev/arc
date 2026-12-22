---
created: 2026-10-16
updated: 2026-10-19
---
# Legacy names: old spellings are read, new ones are written (ruling 45)

Operator ruling 45: read the old spellings, write the new ones. After the Easy and OpenClaw names became Player One, text the user wrote before the rename (scheduled-task text, workspace skills, notes, memory files) still names things the old way, and an agent copies those names into tool calls as written. Stored data is never rewritten; only the call, or the value being read, is normalised, and every shim goes through one owner, `runtime/src/canon/legacy-names.ts`. The rename's rulings (ruling 45 relaxed the earlier "no permanent compat readers" for stored data) and the held stored formats are in an internal note and an internal plan; free text in user data cannot be migrated, which is why these call-boundary readers exist. The earlier renames are in [brand-rename-easy](brand-rename-easy.md). The central argument check these shims run inside is [tool-argument-checks](../tools/tool-argument-checks.md).

## Where the old names are read

`normalizeLegacyConfig` maps old names inside the config file, and `legacy-names.ts` also owns stored-key and browser-profile maps. That was not enough: free text in user data never passes through config normalisation, and a tool refused the call. After the 2026-10-15 in-place conversion, scheduled tasks failed with `Validation failed for tool "exec": connectionRef.provider: must be equal to constant ... The call did not run.` because a workspace skill and the task text still carried `"provider":"easy"`. The shims now sit at the tool-input boundaries:

- **Vault and connection refs.** `prepareCheckedToolArguments` (`runtime/src/agents/tools/tool-arguments.ts`) reads every call through `normalizeLegacyRefsDeep` before the tool's own preparation and schema check, so a ref under `easy` or `openclaw` reaches every tool (exec, `oc_vault`, connections, providers, voice setup, Fold sources, flowdown capability checks, dynamic-tool secrets) as `player-one`. A provider that was never ours is still refused. The HTTP `/tools/invoke` path reads its body the same way.
- **The Vault launcher.** `normalizeLegacyVaultLauncherCommand` (V3) renames `easy-vault` to `player-one-vault` where it stands as the command word (also quoted, and under `/usr/local/bin/`); an argument that merely names it is left alone. The exec tool applies it before anything reads the command, because the gateway finds a mediated segment by the launcher's name.
- **Browser profile.** The browser tool reads `profile: "openclaw"` or `"easy"` as `player-one` for this instance's browsers; a call bound for a node keeps the name it gave, since a node may run an older build. Project browser bindings are normalised on read (an internal note).
- **Shipped skill ids.** `skills_load` loads a shipped skill named by its pre-rename id (`easy-workspaces`, `rider-router`) under its current id, but only when nothing answers to the old id, so an operator's own copy under the old name still wins.
- Each shim logs one debug line naming the deprecated spelling, never the value. Each commit's tests fail with its read removed.

The cron store needed no change: its structured fields (payload kind, delivery, session target and key, agent id) held no old names; the old names were only ever in free text.

## Not shimmed, and what that needs

- Paths under an old config home inside free shell text (`~/.openclaw/workspaces/...` in task text) work only because `~/.easy`, `~/.openclaw` and `~/.clawdbot` are links to `~/.1p`. Rewriting paths inside arbitrary commands cannot be exact, so an imported or converted instance needs the same links made at import or boot (an internal note re-makes the `~/.openclaw -> .1p` link at every boot). The same applies to anything that records a path under the old state-directory name (for example the passthrough reaper's quarantine manifests, see an internal note).
- A cron `payload.model` with an old provider id: only internal providers were renamed (`easy-voice`, `easy-dev-fake`, `easy-test-harness`, `easy-proxy`), so no user schedule is expected to pin one.
- Process env names (`EASY_*`, `OPENCLAW_*`) are set by the platform, not stored with user data, and the config `env` block is already normalised. A socket path in `exec-approvals.json` under `~/.clawdbot` is read only by the node host, and the link covers it.

## Adding or checking a shim

Put the map in `legacy-names.ts` and call it at the boundary where the value is read, never by rewriting stored data. The contract test (`legacy-names.test.ts`) pins that each map's right-hand side matches the owner's current spelling. A shim's test must fail with the read removed. The local gate for a change in `tool-arguments.ts` or `bash-tools.exec.ts` is wide: those files sit under most runner and gateway suites, and a full `vitest related` over them did not finish in 50 minutes on the dev box, so batch the new and touched test files plus the files that import the changed module.

## Dated record

- an internal note
