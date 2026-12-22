// Dev fake-provider activation (ENV-gated test fixture).
//
// When PLAYER_ONE_DEV_FAKE_PROVIDER=1 this module:
//   1. Starts a loopback OpenAI-compatible test server (see server.ts).
//   2. Injects models.providers.player-one-dev-fake into 1p.json so the fake
//      model ids are dispatchable and surface in models.list.
//   3. Provisions one dedicated agent per fake model (dev-fake-16k ..
//      dev-fake-tool-128k), each pinned to its model. A tester just talks to the
//      agent for the behaviour they want to exercise -- no /model juggling.
//
// When the flag is unset it starts nothing and removes the provider entry and
// every dev-fake-* agent it previously wrote (workspace files are left in place).
//
// Config writes use the shared config transaction so concurrent boot writers
// cannot erase one another's changes.

import * as path from "node:path";
import { settleNewAgentRecord } from "../agents/agent-record/settle.js";
import { ensureAuthProfileSymlink } from "../agents/auth-profiles/symlinks.js";
import { bootstrapAgentWorkspace } from "../agents/registry/agent-workspace-bootstrap.js";
import { playerOneStatePath as statePath, playerOneWorkspaceDir as workspaceDirFor } from "../canon/paths.js";
import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import {
  DEV_FAKE_MODELS,
  DEV_FAKE_PROVIDER_ID,
  buildProviderEntry,
  devFakeAgentId,
  devFakeAgentName,
  devFakeAgentToolProfile,
  isDevFakeAgentId,
  resolveDevFakePort,
  type DevFakeModel,
} from "./catalog.js";
import { isDevFakeProviderEnabled, recordDevFakeListeningPort } from "./gate.js";
import { reconcileDevFakeRouting } from "./routing.js";
import { createDevFakeServer } from "./server.js";

type Logger = { info: (m: string) => void; warn: (m: string) => void };

// Agent-management tag. Matches the "System" tag db.ts seeds for the other
// platform-owned agents (passthrough / flowdown-compiler / engram) so the
// dev-fake agents group under the same System tab rather than mixing in with
// the operator's own agents.
const SYSTEM_TAG = "System";

// Path helpers: config + agent dir come from the runtime canon state-dir
// helper (so PLAYER_ONE_STATE_DIR / PLAYER_ONE_CONFIG_PATH overrides are honoured),
// while workspaces stay HOME-relative to match Player One's default workspace
// resolver (see player-one/src/agents/workspace.ts).
function agentDirFor(agentId: string): string {
  return statePath("agents", agentId);
}

interface PlayerOneConfig {
  models?: { providers?: Record<string, unknown>; [k: string]: unknown };
  agents?: { list?: Array<Record<string, unknown>>; [k: string]: unknown };
  [k: string]: unknown;
}

/**
 * The dev-fake agents' tool policy is an INTENT, not a resolution.
 *
 * This fixture writes a bare `{ profile }`; the core-agent provisioning sweep
 * then resolves that profile into the full policy the agent runs on -- for
 * `coding` that is `{ profile: "coding", alsoAllow: [...] }`, keeping the
 * profile field. `minimal` it retains untouched (`isRetainedAgentToolPolicy`).
 *
 * Until 2026-08-29 the reconcile spread its bare `{ profile }` back over the
 * entry on every boot, discarding the resolution, and the sweep resolved it
 * again on the next one: two writers rewriting `1p.json` for ever over
 * the same four entries -- the ones `devFakeAgentToolProfile` gives `coding`,
 * i.e. `dev-fake-16k` and the three `dev-fake-tool-*`. Deploy 29 named it:
 * `writer=dev-fake-provider-reconcile ... [changed: $.agents.list]`.
 *
 * So the rule is ownership, not comparison: once something has resolved the
 * profile this fixture asked for, the resolution is not ours to overwrite. A
 * DIFFERENT profile is still reset to the bare intent, so a catalogue change
 * (a model moving between `coding` and `minimal`) is still applied and the
 * sweep re-resolves it on the following boot.
 */
function keepResolvedToolPolicy(
  existing: Record<string, unknown> | undefined,
  model: DevFakeModel,
): Record<string, unknown> {
  const wanted = devFakeAgentToolProfile(model);
  const current = existing?.tools;
  if (
    current &&
    typeof current === "object" &&
    !Array.isArray(current) &&
    (current as { profile?: unknown }).profile === wanted
  ) {
    return current as Record<string, unknown>;
  }
  return { profile: wanted };
}

function buildAgentEntry(model: DevFakeModel, existing?: Record<string, unknown>): Record<string, unknown> {
  const id = devFakeAgentId(model);
  const name = devFakeAgentName(model);
  return {
    id,
    name,
    workspace: workspaceDirFor(id),
    agentDir: agentDirFor(id),
    skills: [],
    tools: keepResolvedToolPolicy(existing, model),
    identity: { name, emoji: "🧪" },
    subagents: { allowAgents: [] },
  };
}

/**
 * Apply the player-one-dev-fake provider + per-window dev-fake-* agent mutations to a
 * config object. Returns true if anything changed. Touches ONLY our keys.
 */
export function applyDevFakeMutations(config: PlayerOneConfig, enabled: boolean): boolean {
  let changed = false;

  if (!config.models) {
    config.models = {};
  }
  if (!config.models.providers) {
    config.models.providers = {};
  }
  if (!config.agents) {
    config.agents = {};
  }
  if (!Array.isArray(config.agents.list)) {
    config.agents.list = [];
  }

  const providers = config.models.providers;
  const list = config.agents.list;

  if (enabled) {
    const desired = buildProviderEntry();
    if (JSON.stringify(providers[DEV_FAKE_PROVIDER_ID]) !== JSON.stringify(desired)) {
      providers[DEV_FAKE_PROVIDER_ID] = desired;
      changed = true;
    }
    const desiredIds = new Set<string>();
    for (const model of DEV_FAKE_MODELS) {
      const id = devFakeAgentId(model);
      desiredIds.add(id);
      const idx = list.findIndex((a) => a?.id === id);
      const desired = buildAgentEntry(model, idx === -1 ? undefined : list[idx]);
      if (idx === -1) {
        list.push(desired);
        changed = true;
      } else {
        const reconciled = { ...list[idx], ...desired };
        if (JSON.stringify(list[idx]) !== JSON.stringify(reconciled)) {
          list[idx] = reconciled;
          changed = true;
        }
      }
    }
    // Prune any stale dev-fake-* agent that is no longer a current window
    // (e.g. the earlier singular `dev-fake`).
    for (let i = list.length - 1; i >= 0; i--) {
      const id = textFromUnknown(list[i]?.id ?? "");
      if (isDevFakeAgentId(id) && !desiredIds.has(id)) {
        list.splice(i, 1);
        changed = true;
      }
    }
  } else {
    if (DEV_FAKE_PROVIDER_ID in providers) {
      delete providers[DEV_FAKE_PROVIDER_ID];
      changed = true;
    }
    for (let i = list.length - 1; i >= 0; i--) {
      if (isDevFakeAgentId(textFromUnknown(list[i]?.id ?? ""))) {
        list.splice(i, 1);
        changed = true;
      }
    }
  }

  return changed;
}

/**
 * JSON with every object's keys in sorted order, so two configs that differ
 * only in the ORDER their keys were written compare equal.
 *
 * `applyDevFakeMutations` decides "changed" by `JSON.stringify` against a
 * freshly built literal, which is order-SENSITIVE: it answers true for a
 * provider block whose content is already exactly right but whose keys reached
 * the file in another order (any write that passes the whole config through the
 * zod schema emits schema order, not ours). 1p.json is a JSON document,
 * so key order carries no meaning and rewriting the operator's config to change
 * it is the defect, not the repair.
 */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) => {
    if (val === null || typeof val !== "object" || Array.isArray(val)) {
      return val;
    }
    const source = val as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).toSorted()) {
      sorted[key] = source[key];
    }
    return sorted;
  });
}

/** Key paths at which two values differ, deepest-named, order-insensitive. */
function changedConfigPaths(before: unknown, after: unknown, at = "$", out: string[] = []): string[] {
  if (canonicalJson(before) === canonicalJson(after)) {
    return out;
  }
  const bothPlain = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (bothPlain(before) && bothPlain(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      changedConfigPaths(before[key], after[key], `${at}.${key}`, out);
    }
    return out;
  }
  out.push(at);
  return out;
}

/**
 * Reconcile the player-one-dev-fake provider + dev-fake-* agents in 1p.json.
 *
 * mutateConfigFile supplies the fresh composed roster under the shared lock.
 * The explicit revive/delete ids keep agent.json and tombstones in the same
 * transaction as the root provider and agents-list mutation.
 *
 * The write gate is a canonical comparison of the whole config before and
 * after the mutation, not `applyDevFakeMutations`'s boolean: the boolean is
 * true for a difference of key order alone, and this reconcile was the only
 * `Config overwrite:` line on every mai boot because of it (deploys #23-#25).
 * The paths that actually differ go into the log line, so an unexpected write
 * says which key moved instead of leaving the next reader to guess.
 */
export async function reconcileDevFakeConfig(enabled: boolean, logger: Logger, signal?: AbortSignal): Promise<void> {
  const agentFileDeleteIds: string[] = [];
  const agentFileReviveIds = enabled ? DEV_FAKE_MODELS.map(devFakeAgentId) : [];
  const registeredIds: string[] = [];
  let changedPaths: string[] = [];
  try {
    const outcome = await mutateConfigFile(
      (freshConfig) => {
        const config = freshConfig as PlayerOneConfig;
        const beforeIds = new Set(
          (config.agents?.list ?? []).map((entry) => textFromUnknown(entry?.id ?? "")).filter(isDevFakeAgentId),
        );
        const before = structuredClone(config);
        // Both gates, in this order, and neither is redundant. The boolean
        // still decides first because `applyDevFakeMutations` scaffolds empty
        // `models.providers` / `agents.list` containers before it looks at
        // anything, so a config that needs no work is not byte-identical after
        // the call -- with the flag off, the canonical diff alone would write
        // `agents: { list: [] }` into a config that has no agents block.
        // The canonical diff then removes the false positives the boolean
        // reports: it is order-insensitive, so a block that is already right
        // in another key order stops being a reason to rewrite the file. The
        // pair can only ever turn a write into a skip, never the reverse.
        const changed = applyDevFakeMutations(config, enabled);
        if (!changed) {
          return SKIP_WRITE;
        }
        changedPaths = changedConfigPaths(before, config);
        if (changedPaths.length === 0) {
          return SKIP_WRITE;
        }

        const afterIds = new Set(
          (config.agents?.list ?? []).map((entry) => textFromUnknown(entry?.id ?? "")).filter(isDevFakeAgentId),
        );
        agentFileDeleteIds.splice(0, agentFileDeleteIds.length, ...[...beforeIds].filter((id) => !afterIds.has(id)));
        registeredIds.splice(0, registeredIds.length, ...[...afterIds].filter((id) => !beforeIds.has(id)));
        return true;
      },
      {
        label: "dev-fake-provider-reconcile",
        agentFileReviveIds,
        agentFileDeleteIds,
        signal,
      },
    );
    if (outcome === SKIP_WRITE) {
      return;
    }
    // Each agent this write registered is settled as any newly registered
    // agent is (agents/agent-record/settle.ts).
    for (const agentId of registeredIds) {
      await settleNewAgentRecord(agentId);
    }
    const why = ` [changed: ${changedPaths.join(", ")}]`;
    logger.info(
      enabled
        ? `[dev-fake] registered provider ${DEV_FAKE_PROVIDER_ID} + ${DEV_FAKE_MODELS.length} agents (${DEV_FAKE_MODELS.map(devFakeAgentId).join(", ")})${why}`
        : `[dev-fake] removed provider + dev-fake agents (flag off)${why}`,
    );
  } catch (err) {
    if ((err as { persisted?: unknown } | null)?.persisted === true) {
      logger.warn(
        `[dev-fake] config persisted but runtime refresh failed; continuing: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    if (signal?.aborted) {
      throw err;
    }
    logger.warn(`[dev-fake] failed to update config: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Seed each dev-fake agent workspace (files only -- no 1p.json touch). */
async function bootstrapDevFakeWorkspaces(logger: Logger): Promise<void> {
  for (const model of DEV_FAKE_MODELS) {
    const id = devFakeAgentId(model);
    const workspace = workspaceDirFor(id);
    const agentDir = agentDirFor(id);
    try {
      const result = await bootstrapAgentWorkspace({
        workspace,
        agentDir,
        name: devFakeAgentName(model),
        domain: "dev-fake",
        description: `Throwaway agent pinned to the dev fake-provider model ${model.id} (${model.contextWindow}-token window). Use it for deterministic provider tests without burning real tokens.`,
        role: "worker",
      });
      if (result.filesWritten.length > 0) {
        logger.info(`[dev-fake] bootstrapped ${id} workspace (${result.filesWritten.length} files)`);
      }
    } catch (err) {
      logger.warn(
        `[dev-fake] workspace bootstrap failed for ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      ensureAuthProfileSymlink(agentDir);
      ensureAuthProfileSymlink(path.join(agentDir, "agent"));
    } catch (err) {
      logger.warn(
        `[dev-fake] auth-profile symlink failed for ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * Tag (or untag) the dev-fake agents under the "System" agent-management tag,
 * mirroring db.ts ensureSystemAgentTags. INSERT OR IGNORE is idempotent and
 * does not require the agent to have a workspace row yet (listTags filters those
 * out until it does). Best-effort -- never throws into the boot path.
 */
function reconcileDevFakeAgentTags(enabled: boolean, logger: Logger): void {
  let db;
  try {
    db = getDb();
  } catch (err) {
    logger.warn(`[dev-fake] tag DB unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  try {
    if (enabled) {
      const existing = db.prepare("SELECT position FROM tag_order WHERE tag = ?").get(SYSTEM_TAG) as
        | { position: number }
        | undefined;
      if (!existing) {
        const maxRow = db.prepare("SELECT MAX(position) AS maxPos FROM tag_order").get() as
          | { maxPos: number | null }
          | undefined;
        db.prepare("INSERT INTO tag_order (tag, position) VALUES (?, ?)").run(SYSTEM_TAG, (maxRow?.maxPos ?? -1) + 1);
      }
      for (const model of DEV_FAKE_MODELS) {
        db.prepare("INSERT OR IGNORE INTO agent_tags (agentId, tag) VALUES (?, ?)").run(
          devFakeAgentId(model),
          SYSTEM_TAG,
        );
      }
      logger.info(`[dev-fake] tagged ${DEV_FAKE_MODELS.length} agents under "${SYSTEM_TAG}"`);
    } else {
      for (const model of DEV_FAKE_MODELS) {
        db.prepare("DELETE FROM agent_tags WHERE agentId = ? AND tag = ?").run(devFakeAgentId(model), SYSTEM_TAG);
      }
    }
  } catch (err) {
    logger.warn(`[dev-fake] tag reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Start the loopback test server once per process (globalThis-guarded). */
export function startDevFakeServer(logger: Logger): void {
  const g = globalThis as Record<string, unknown>;
  if (g.__playerOneDevFakeServerStarted) {
    return;
  }
  g.__playerOneDevFakeServerStarted = true;

  const port = resolveDevFakePort();
  const server = createDevFakeServer(logger);
  server.on("error", (err) =>
    logger.warn(`[dev-fake] server error: ${err instanceof Error ? err.message : String(err)}`),
  );
  server.listen(port, "127.0.0.1", () => {
    recordDevFakeListeningPort(port);
    logger.info(`[dev-fake] test server listening on http://127.0.0.1:${port}`);
  });
  server.unref();
}

/**
 * Single entry point called from the boot sequence. Gated on
 * PLAYER_ONE_DEV_FAKE_PROVIDER; safe to call unconditionally. Config writes are
 * sequenced after the other boot writers by the caller.
 */
export async function reconcileDevFakeProvider(logger: Logger, signal?: AbortSignal): Promise<void> {
  // `signal` is the gateway's close (`gateway/boot-jobs.ts`): honoured between
  // the steps, never inside one.
  const enabled = isDevFakeProviderEnabled();
  if (enabled) {
    startDevFakeServer(logger);
    await bootstrapDevFakeWorkspaces(logger);
    signal?.throwIfAborted();
    await reconcileDevFakeConfig(true, logger, signal);
    signal?.throwIfAborted();
    reconcileDevFakeAgentTags(true, logger);
  } else {
    await reconcileDevFakeConfig(false, logger, signal);
    signal?.throwIfAborted();
    reconcileDevFakeAgentTags(false, logger);
  }
  signal?.throwIfAborted();
  await reconcileDevFakeRouting(enabled, logger, signal);
}
