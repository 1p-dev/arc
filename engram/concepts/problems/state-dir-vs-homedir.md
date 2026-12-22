---
created: 2026-05-13
updated: 2026-08-01
---
# State Directory and Config Path Must Not Be Hardcoded

The single source of truth is `runtime/src/canon/paths.ts`, the platform layout fact: the state dir and the config home as the two roots, and every tree that hangs off them. It imports the config-location fact (`canon/config-path.ts`: the state dir and the config file, legacy names included). Every file that needs a state-dir, config-file, agents, workspaces, skills or Fold path imports from there; plugin code takes the same functions from `easy/plugin-sdk/easy-paths` under the names it always used. Hardcoding `os.homedir()` plus `.openclaw` writes to the wrong place on container and tenant deployments where `OPENCLAW_STATE_DIR` (and sometimes `OPENCLAW_CONFIG_PATH`) point elsewhere.

## Use these (from `canon/paths.ts`; plugin alias in brackets)

- `resolvePlayerOneConfigPath()` [`getConfigPath()`] -- the `openclaw.json` path. Honours `OPENCLAW_CONFIG_PATH` (trimmed, `~`-expanded, resolved), then `<stateDir>/openclaw.json`.
- `resolvePlayerOneStateDir()` [`getStateDir()`] -- the state-dir root. `OPENCLAW_STATE_DIR` (trimmed, `~`-expanded, resolved), else an existing `~/.openclaw`, else an existing legacy dir, else `~/.openclaw`. There is no setter: the gateway and the plugin run one resolver.
- `playerOneStatePath(...segments)` [`statePath`] -- any file under the state dir; `resolvePlayerOneAgentsDir()` / `resolvePlayerOneAgentDir(id)` -- `<state>/agents[/<id>]`.
- `resolvePlayerOneConfigHome()` [`getConfigHome()`] -- `~/.openclaw` under the effective home (`OPENCLAW_HOME`, else `HOME`). NOT the state dir.
- `resolvePlayerOneWorkspacesDir()` / `playerOneWorkspaceDir(agentId)` [`getWorkspacesDir` / `workspaceDir`] -- **intentional HOME-relative exception** for the conventional workspace root, which lives at `$HOME/.openclaw/workspaces/...` by design. Do NOT replace these with state-dir paths; resolve an EXISTING agent's workspace from its registration (`agents/workspace.ts`).
- `resolvePlayerOneCustomSkillsDir()`, `resolvePlayerOneCanonicalAuthDir()`, `playerOneWorkspaceStatePath(ws)`, `resolvePlayerOneWorkspaceBase()`, `toFoldPath(localPath)` -- the rest of the layout, all HOME-relative except the state-dir ones above.

## Writes

Every live `openclaw.json` mutation goes through the gateway's one write transaction: `writeConfigFile` with a write snapshot, or `mutateConfigFile` from `runtime/src/config/mutate.ts` (plugin: `player-one/plugin-sdk/player-one-config`), which takes the shared lease, reads the file fresh, composes the file-backed agents in, applies the mutator and persists through the transaction. `writeLegacyConfigCopySync` (`config/legacy-config-copy.ts`) exists only for onboarding's non-live legacy copies and refuses the live config and every alias of it.

## Failure Shape

On bare-metal installs, the home directory and state directory often coincide, hiding the bug. On tenant deployments, reads may use the correct state directory while writes go to a home-directory lookalike tree. The file exists, but the gateway never reads it.

Session fork and copy flows are especially vulnerable because title or index state can update correctly while the transcript file lands in the wrong session store.

## Review Rule

Treat new `os.homedir() + ".1p"` state reads or writes in plugin code as a bug unless the code is explicitly reading user config that truly lives there.

## History

- 2026-05-13: Captured after a forked chat appeared in navigation but loaded empty history on a tenant deployment.

## Current split-layout and recovery contract

Player One intentionally keeps more than one persistent root. Gateway-owned runtime state, databases, routing and extension state use the resolved State directory. Default and registered agent workspaces, installed skills, the canonical auth store and legacy user-prompt compatibility files retain their platform-defined HOME locations. Callers choose through the central helper for the data they own; unifying paths by string replacement is a regression.

One-time recovery is missing-only and fail-open per item. It never overwrites, deletes a source, follows a source or target symlink, or derives collision names from secret data. Regular files are staged, flushed, byte-verified and published without clobbering. SQLite uses the backup API plus integrity checks so committed WAL contents form one coherent snapshot. Separate markers cover independently restored HOME and State mounts.

When both config copies exist, State is authoritative and no recursive key merge is permitted because an absent State subtree may be a deliberate deletion. Preserve both originals in generationed backups, retain State byte-for-byte, sanitise only through the boot guard, and make HOME a compatibility symlink. See an internal note and an internal note.
