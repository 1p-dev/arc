/**
 * Canon fact: where the platform's trees are.
 *
 * Easy keeps two roots on purpose, and they coincide only on bare metal:
 *
 *   the STATE DIR   -- `EASY_STATE_DIR` (or its legacy OpenClaw spelling), else the
 *                      config home. Mutable runtime state: the live config
 *                      file, per-agent registration and session stores, the
 *                      databases. `/data/state` on a k8s tenant, the config
 *                      home on mai.
 *   the CONFIG HOME -- an existing `~/.easy` first, real or the migration's
 *                      symlink onto `~/.openclaw`; else an existing
 *                      `~/.openclaw`; else `~/.easy`. Two DISTINCT real trees
 *                      keep the old one and say so loudly (the split valve in
 *                      `./config-path.ts`). Under the effective home
 *                      (`EASY_HOME`, or its legacy OpenClaw spelling, else HOME). The
 *                      intentionally HOME-managed trees: workspaces, synced
 *                      and custom skills, skill-data, agent templates,
 *                      extensions, the canonical auth store.
 *
 * Both names work everywhere and mean the same thing (R1 stage 1): the Easy
 * spelling is preferred, the old one accepted, and nothing here creates a tree
 * or a file under the new name -- `./env-names.ts` owns the pairs, and
 * `./config-path.ts` owns the two "preferred when present" rules.
 *
 * A path check that passes on mai therefore proves nothing about k8s. Every
 * consumer, gateway or plugin, picks the root its artefact actually lives in
 * through the resolvers here; nothing else derives `~/.openclaw` or
 * `<stateDir>/...` on its own. The 2026-06-14 incident (the plugin resolved
 * `os.homedir()` where the gateway read `EASY_STATE_DIR`, and put its
 * database in a different tree on k8s) and the 2026-08-17 one (two writes to a
 * same-named config under the config home that the gateway never reads) are
 * both this fact restated by hand.
 *
 * The state dir and the config file path themselves are owned by
 * `./config-path.ts` (the config-location fact, canon.md ruling 16); this
 * module imports them and owns everything that hangs off the two roots. The
 * container preflight (`plugin/scripts/docker-setup.mjs`) cannot import
 * TypeScript and is source-pinned in `config-path.test.ts`.
 */

import os from "node:os";
import path from "node:path";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import {
  resolveCanonicalConfigPath,
  resolvePreferredConfigHome,
  resolveStateDir,
} from "./config-path.js";
import { stripHomeSpellingPrefix } from "./path-spellings.js";

type Env = NodeJS.ProcessEnv;

/** `<stateDir>/agents` -- per-agent registration, sessions, transcripts. */
export const AGENTS_DIRNAME = "agents";
/** `<configHome>/workspaces` -- the conventional workspace root. */
export const WORKSPACES_DIRNAME = "workspaces";
/** `<configHome>/custom-skills` -- skills this instance's agents create. */
export const CUSTOM_SKILLS_DIRNAME = "custom-skills";
/** `<workspace>/.openclaw/workspace-state.json` -- the setup-complete marker. */
export const WORKSPACE_STATE_DIRNAME = ".openclaw";
export const WORKSPACE_STATE_FILENAME = "workspace-state.json";

/**
 * The state dir: `EASY_STATE_DIR` (trimmed, `~`-expanded, resolved), else
 * an existing `~/.easy`, else an existing `~/.openclaw`, else an existing
 * legacy dir, else `~/.easy`.
 * Delegates to the config-location fact; kept here as the one Easy-named entry.
 */
export function resolveEasyStateDir(env: Env = process.env): string {
  return resolveStateDir(env);
}

/** A path under the state dir. */
export function easyStatePath(...segments: string[]): string {
  return path.join(resolveEasyStateDir(), ...segments);
}

/**
 * The live config file: `EASY_CONFIG_PATH` (trimmed, `~`-expanded,
 * resolved), else `<stateDir>/easy.json` where the Easy name is present and
 * `<stateDir>/openclaw.json` where only an older one is. This is the canonical answer;
 * the gateway's existing-candidate preference (`resolveConfigPathCandidate`,
 * which also honours legacy filenames and dirs) gives the same answer on every
 * Easy layout, which `paths.test.ts` pins.
 */
export function resolveEasyConfigPath(env: Env = process.env): string {
  return resolveCanonicalConfigPath(env);
}

/**
 * The config home under the effective home (`EASY_HOME`, else its legacy OpenClaw spelling,
 * else HOME, else the OS home): an existing `~/.easy` first, else an
 * existing `~/.openclaw`, else `~/.easy` (`config-path.ts`'s
 * resolvePreferredConfigHome). NOT the state dir: on a k8s tenant the two
 * diverge, and mixing them up stays invisible until it reaches one.
 */
export function resolveEasyConfigHome(
  env: Env = process.env,
  homedir: () => string = os.homedir,
): string {
  return resolvePreferredConfigHome(() => resolveRequiredHomeDir(env, homedir), env);
}

/**
 * The config home under a home directory the caller has ALREADY resolved.
 *
 * For the callers that are handed an explicit home and must not let the
 * environment override it -- `config/credential-paths.ts` resolves the legacy
 * credentials root from a home a scoped run supplies, and passing that through
 * `resolveEasyConfigHome` would let HOME win over it (#553).
 */
export function easyConfigHomeUnder(home: string, env: Env = process.env): string {
  return resolvePreferredConfigHome(() => home, env);
}

/** A path under the config home. */
export function easyConfigHomePath(...segments: string[]): string {
  return path.join(resolveEasyConfigHome(), ...segments);
}

/** `<stateDir>/agents`. */
export function resolveEasyAgentsDir(env: Env = process.env): string {
  return path.join(resolveEasyStateDir(env), AGENTS_DIRNAME);
}

/** `<stateDir>/agents/<agentId>`: the agent's registration file, sessions and transcripts. */
export function resolveEasyAgentDir(agentId: string, env: Env = process.env): string {
  return path.join(resolveEasyAgentsDir(env), agentId);
}

/**
 * The conventional workspaces root, `<configHome>/workspaces`. Agent creation
 * registers `<root>/<id>` explicitly; an existing agent may have registered a
 * custom or shared path, so resolve an EXISTING agent's workspace from its
 * registration (`agents/workspace.ts`), never by deriving it from the id.
 */
export function resolveEasyWorkspacesDir(env: Env = process.env): string {
  return path.join(resolveEasyConfigHome(env), WORKSPACES_DIRNAME);
}

/** The explicit conventional workspace path used when creating an agent. */
export function easyWorkspaceDir(agentId: string, env: Env = process.env): string {
  return path.join(resolveEasyWorkspacesDir(env), agentId);
}

/** `<workspace>/.openclaw/workspace-state.json`, wherever the workspace is. */
export function easyWorkspaceStatePath(workspaceDir: string): string {
  return path.join(workspaceDir, WORKSPACE_STATE_DIRNAME, WORKSPACE_STATE_FILENAME);
}

/**
 * The SINGLE-STORE canonical auth dir, `<configHome>/agents/default/agent`,
 * HOME-relative regardless of the state dir. It is the live store only while
 * single-store is enabled (`agents/auth-profiles/paths.ts` decides); a caller
 * asking where the live credential is gates on that, never on this path alone.
 */
export function resolveEasyCanonicalAuthDir(env: Env = process.env): string {
  return path.join(resolveEasyConfigHome(env), AGENTS_DIRNAME, "default", "agent");
}

/**
 * `<configHome>/custom-skills`: the skills this instance's agents create and
 * share. Separate from the bundled `<configHome>/skills`, which skills-sync
 * overwrites every boot, so a redeploy never clears it.
 */
export function resolveEasyCustomSkillsDir(env: Env = process.env): string {
  return path.join(resolveEasyConfigHome(env), CUSTOM_SKILLS_DIRNAME);
}

/**
 * The workspace base the orchestration layer scans and the Fold translation
 * strips: `WORKSPACE_BASE_PATH` when set, else the conventional workspaces root.
 */
export function resolveEasyWorkspaceBase(env: Env = process.env): string {
  const explicit = env.WORKSPACE_BASE_PATH?.trim();
  return explicit && explicit.length > 0 ? explicit : resolveEasyWorkspacesDir(env);
}

/**
 * Translate a workspace path into the path Fold sees. The gateway has a
 * workspace at `<workspaceBase>/bay`; Fold's container mounts the same
 * directory under `FOLD_WORKSPACE_PREFIX` (for example `/data/workspaces`).
 * A path from another service is never yours to stat: anything Fold is told
 * about, or answers with, goes through here. Without a prefix, or for a path
 * outside the base, the local path is returned verbatim.
 *
 * The local path is usually PERSISTED: `knowledge/fold-manager.ts` derives it
 * from a `memory_systems.system_root` row and compares the result against a
 * Fold project's stored `root_path`. Rows written before the 2026-09-02
 * spelling flip say `~/.openclaw/...` and rows written after say `~/.easy/...`
 * -- for the same directory, since one is a symlink onto the other and no row
 * is ever rewritten. Both must translate to the SAME Fold path, or a healthy
 * binding reads as gone and the heal re-adopts the world; hence the prefix
 * match runs over `canon/path-spellings.ts` rather than the base alone. The
 * OUTPUT is unchanged for every path that matched before.
 */
export function toFoldPath(localPath: string, env: Env = process.env): string {
  const foldPrefix = env.FOLD_WORKSPACE_PREFIX?.trim();
  if (!foldPrefix) return localPath;

  const base = resolveEasyWorkspaceBase(env);
  const relative = stripHomeSpellingPrefix(base, localPath, env); // e.g. "/bay"
  if (relative === undefined) return localPath;

  return path.posix.join(foldPrefix, relative);
}
