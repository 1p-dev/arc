// Dev fake-provider activation (ENV-gated test fixture).
//
// When EASY_DEV_FAKE_PROVIDER=1 this module:
//   1. Starts a loopback OpenAI-compatible test server (see server.ts).
//   2. Injects models.providers.easy-dev-fake into openclaw.json so the fake
//      model ids are dispatchable and surface in models.list.
//   3. Provisions one dedicated agent per fake model (dev-fake-16k ..
//      dev-fake-tool-128k), each pinned to its model. A tester just talks to the
//      agent for the behaviour they want to exercise -- no /model juggling.
//
// When the flag is unset it starts nothing and removes the provider entry and
// every dev-fake-* agent it previously wrote (workspace files are left in place).
//
// Config writes use a verify-and-retry loop (see reconcileDevFakeConfig) so they
// survive the other concurrent boot-time openclaw.json writers.

import { composeAgentsIntoConfig } from "../config-write.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { writeConfigAtomic } from "../config-atomic-write.js";
import { getConfigPath, statePath, workspaceDir as workspaceDirFor } from "../openclaw-paths.js";

import {
  DEV_FAKE_MODELS,
  DEV_FAKE_PROVIDER_ID,
  buildProviderEntry,
  devFakeAgentId,
  devFakeAgentName,
  devFakeModelRef,
  isDevFakeAgentId,
  resolveDevFakePort,
  type DevFakeModel,
} from "./catalog.js";
import { createDevFakeServer } from "./server.js";
import { bootstrapAgentWorkspace } from "../agent-workspace-bootstrap.js";
import { ensureAuthProfileSymlink } from "../auth-profiles-link.js";
import { getDb } from "../db.js";

type Logger = { info: (m: string) => void; warn: (m: string) => void };

// Agent-management tag. Matches the "System" tag db.ts seeds for the other
// platform-owned agents (passthrough / flowdown-compiler / engram) so the
// dev-fake agents group under the same System tab rather than mixing in with
// the operator's own agents.
const SYSTEM_TAG = "System";

export function isDevFakeProviderEnabled(): boolean {
  return (process.env.EASY_DEV_FAKE_PROVIDER ?? "").trim() === "1";
}

// Path helpers: config + agent dir come from the openclaw-paths state-dir
// helper (so OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH overrides are honoured),
// while workspaces stay HOME-relative to match openclaw's default workspace
// resolver (see openclaw/src/agents/workspace.ts).
function agentDirFor(agentId: string): string {
  return statePath("agents", agentId);
}

interface OpenClawConfig {
  models?: { providers?: Record<string, unknown>; [k: string]: unknown };
  agents?: { list?: Array<Record<string, unknown>>; [k: string]: unknown };
  [k: string]: unknown;
}

async function readConfig(configPath: string, logger: Logger): Promise<OpenClawConfig | null> {
  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf-8");
  } catch {
    return null; // no config yet
  }
  try {
    return composeAgentsIntoConfig(JSON.parse(raw) as Record<string, any>) as OpenClawConfig;
  } catch (err) {
    logger.warn(
      `[dev-fake] could not parse ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

function buildAgentEntry(model: DevFakeModel): Record<string, unknown> {
  const id = devFakeAgentId(model);
  const name = devFakeAgentName(model);
  return {
    id,
    name,
    workspace: workspaceDirFor(id),
    agentDir: agentDirFor(id),
    // fallbacks: [] disables model fallback (an explicit empty array is the
    // documented disable). A dev-fake agent must surface its own echo-provider
    // failures, never silently fall back to a real model -- both so the failure
    // injection is testable and so FAKE-AGENTS' "no fallback to a real model"
    // promise actually holds on failure.
    model: { primary: devFakeModelRef(model), fallbacks: [] },
    skills: [],
    tools: { profile: "coding" },
    identity: { name, emoji: "🧪" },
    subagents: { allowAgents: [] },
  };
}

/**
 * Apply the easy-dev-fake provider + per-window dev-fake-* agent mutations to a
 * config object. Returns true if anything changed. Touches ONLY our keys.
 */
function applyDevFakeMutations(config: OpenClawConfig, enabled: boolean): boolean {
  let changed = false;

  if (!config.models) config.models = {};
  if (!config.models.providers) config.models.providers = {};
  if (!config.agents) config.agents = {};
  if (!Array.isArray(config.agents.list)) config.agents.list = [];

  const providers = config.models.providers as Record<string, unknown>;
  const list = config.agents.list as Array<Record<string, unknown>>;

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
      const ref = devFakeModelRef(model);
      const idx = list.findIndex((a) => a?.id === id);
      if (idx === -1) {
        list.push(buildAgentEntry(model));
        changed = true;
      } else {
        // Keep each agent pinned to its own window with fallbacks disabled.
        const entry = list[idx]!;
        const model0 = entry.model as { primary?: string; fallbacks?: unknown } | undefined;
        const fallbacksDisabled =
          Array.isArray(model0?.fallbacks) && model0.fallbacks.length === 0;
        if (model0?.primary !== ref || !fallbacksDisabled) {
          entry.model = { primary: ref, fallbacks: [] };
          changed = true;
        }
      }
    }
    // Prune any stale dev-fake-* agent that is no longer a current window
    // (e.g. the earlier singular `dev-fake`).
    for (let i = list.length - 1; i >= 0; i--) {
      const id = String(list[i]?.id ?? "");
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
      if (isDevFakeAgentId(String(list[i]?.id ?? ""))) {
        list.splice(i, 1);
        changed = true;
      }
    }
  }

  return changed;
}

/**
 * Reconcile the easy-dev-fake provider + dev-fake-* agents in openclaw.json.
 *
 * The gateway has several concurrent boot-time openclaw.json writers
 * (inject-curated-models, ensureCoreAgents, model-routing-check, ...). Each does
 * its own read-modify-write, so a writer holding a stale snapshot can land a
 * write AFTER ours and clobber our keys. A single write is not enough. We loop:
 * read fresh, apply only our keys, write, then verify the change stuck across a
 * re-read; if a concurrent writer clobbered it we re-apply. The other writers
 * each fire once per boot, so a few passes outlast them.
 */
async function reconcileDevFakeConfig(enabled: boolean, logger: Logger): Promise<void> {
  const configPath = getConfigPath();
  const MAX_PASSES = 6;
  let wrote = false;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const config = await readConfig(configPath, logger);
    if (!config) return;
    const changed = applyDevFakeMutations(config, enabled);
    if (!changed) {
      if (wrote) logger.info(`[dev-fake] config settled after ${pass} reconcile pass(es)`);
      return;
    }
    try {
      await writeConfigAtomic(configPath, config);
    } catch (err) {
      logger.warn(
        `[dev-fake] failed to write ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    if (!wrote) {
      wrote = true;
      logger.info(
        enabled
          ? `[dev-fake] registered provider ${DEV_FAKE_PROVIDER_ID} + ${DEV_FAKE_MODELS.length} agents (${DEV_FAKE_MODELS.map(devFakeAgentId).join(", ")})`
          : `[dev-fake] removed provider + dev-fake agents (flag off)`,
      );
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  logger.warn(
    `[dev-fake] config did not settle after ${MAX_PASSES} passes (a concurrent openclaw.json writer keeps clobbering it)`,
  );
}

/** Seed each dev-fake agent workspace (files only -- no openclaw.json touch). */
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
      logger.warn(`[dev-fake] workspace bootstrap failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      ensureAuthProfileSymlink(agentDir);
      ensureAuthProfileSymlink(path.join(agentDir, "agent"));
    } catch (err) {
      logger.warn(`[dev-fake] auth-profile symlink failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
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
        db.prepare("INSERT INTO tag_order (tag, position) VALUES (?, ?)").run(
          SYSTEM_TAG,
          (maxRow?.maxPos ?? -1) + 1,
        );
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
        db.prepare("DELETE FROM agent_tags WHERE agentId = ? AND tag = ?").run(
          devFakeAgentId(model),
          SYSTEM_TAG,
        );
      }
    }
  } catch (err) {
    logger.warn(`[dev-fake] tag reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Start the loopback test server once per process (globalThis-guarded). */
export function startDevFakeServer(logger: Logger): void {
  const g = globalThis as Record<string, unknown>;
  if (g.__easyDevFakeServerStarted) return;
  g.__easyDevFakeServerStarted = true;

  const port = resolveDevFakePort();
  const server = createDevFakeServer(logger);
  server.on("error", (err) =>
    logger.warn(`[dev-fake] server error: ${err instanceof Error ? err.message : String(err)}`),
  );
  server.listen(port, "127.0.0.1", () => {
    logger.info(`[dev-fake] test server listening on http://127.0.0.1:${port}`);
  });
  server.unref();
}

/**
 * Single entry point called from the boot sequence. Gated on
 * EASY_DEV_FAKE_PROVIDER; safe to call unconditionally. Config writes are
 * sequenced after the other boot writers by the caller.
 */
export async function reconcileDevFakeProvider(logger: Logger): Promise<void> {
  if (isDevFakeProviderEnabled()) {
    startDevFakeServer(logger);
    await bootstrapDevFakeWorkspaces(logger);
    await reconcileDevFakeConfig(true, logger);
    reconcileDevFakeAgentTags(true, logger);
  } else {
    await reconcileDevFakeConfig(false, logger);
    reconcileDevFakeAgentTags(false, logger);
  }
}
