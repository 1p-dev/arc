import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  getRuntimeConfigSourceSnapshot,
  projectConfigOntoRuntimeSourceSnapshot,
  type PlayerOneConfig,
  loadConfig,
} from "../config/config.js";
import { createConfigRuntimeEnv } from "../config/env-vars.js";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isRecord, resolveUserPath } from "../utils.js";
import { resolvePlayerOneCodingAgentDir } from "./agent-paths.js";
import { isAuthSingleStoreEnabled } from "./auth-profiles/paths.js";
import { planPlayerOneModelsJson } from "./models-config.plan.js";
import { syncConfiguredModelMetadata } from "./providers/discovered-model-metadata.js";
import { applyProvidersOverlay } from "./providers/overlay.js";

const log = createSubsystemLogger("models-config");

const MODELS_JSON_WRITE_LOCKS = new Map<string, Promise<void>>();
const MODELS_JSON_READY_CACHE = new Map<
  string,
  Promise<{ fingerprint: string; result: { agentDir: string; wrote: boolean } }>
>();

async function readFileMtimeMs(pathname: string): Promise<number | null> {
  try {
    const stat = await fs.stat(pathname);
    return Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).toSorted(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
}

async function buildModelsJsonFingerprint(params: {
  config: PlayerOneConfig;
  sourceConfigForSecrets: PlayerOneConfig;
  agentDir: string;
}): Promise<string> {
  const authProfilesMtimeMs = await readFileMtimeMs(path.join(params.agentDir, "auth-profiles.json"));
  const modelsFileMtimeMs = await readFileMtimeMs(path.join(params.agentDir, "models.json"));
  const envShape = createConfigRuntimeEnv(params.config, {});
  return stableStringify({
    config: params.config,
    sourceConfigForSecrets: params.sourceConfigForSecrets,
    envShape,
    authProfilesMtimeMs,
    modelsFileMtimeMs,
  });
}

async function readExistingModelsFile(pathname: string): Promise<{
  raw: string;
  parsed: unknown;
}> {
  try {
    const raw = await fs.readFile(pathname, "utf8");
    return {
      raw,
      parsed: JSON.parse(raw) as unknown,
    };
  } catch {
    return {
      raw: "",
      parsed: null,
    };
  }
}

async function ensureModelsFileMode(pathname: string): Promise<void> {
  await fs.chmod(pathname, 0o600).catch(() => {
    // best-effort
  });
}

async function writeModelsFileAtomic(targetPath: string, contents: string): Promise<void> {
  // randomUUID, not the clock: `${pid}.${Date.now()}` is unique BETWEEN
  // processes and not WITHIN one, so two writers starting in the same
  // millisecond share a temp path, both fill it, and the second rename finds
  // nothing (the site-mounts.json ENOENT of 2026-08-04). The write lock keeps
  // this module's own callers apart, but worker threads share a pid.
  const tempPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tempPath, contents, { mode: 0o600 });
  await fs.rename(tempPath, targetPath);
}

function resolveModelsConfigInput(config?: PlayerOneConfig): {
  config: PlayerOneConfig;
  sourceConfigForSecrets: PlayerOneConfig;
} {
  const runtimeSource = getRuntimeConfigSourceSnapshot();
  if (!config) {
    const loaded = loadConfig();
    return {
      // Apply the providers-store overlay onto the source snapshot too so
      // models.json rebuilds always see connected store addresses (and treat
      // them as explicit baseUrls during merge), rather than falling back to
      // plugin defaults or preserving a stale models.json baseUrl.
      config: runtimeSource ? applyProvidersOverlay(runtimeSource) : loaded,
      sourceConfigForSecrets: runtimeSource ?? loaded,
    };
  }
  if (!runtimeSource) {
    return {
      config: applyProvidersOverlay(config),
      sourceConfigForSecrets: config,
    };
  }
  const projected = projectConfigOntoRuntimeSourceSnapshot(config);
  return {
    config: applyProvidersOverlay(projected),
    // If projection is skipped (for example incompatible top-level shape),
    // keep managed secret persistence anchored to the active source snapshot.
    sourceConfigForSecrets: projected === config ? runtimeSource : projected,
  };
}

/**
 * Serialize models.json work for one target path.
 *
 * THE GUARANTEE: at most one write is ever in flight for a target path, and the
 * file is replaced by rename (see `writeModelsFileAtomic`), so every reader
 * sees one writer's complete document and never a blend of two.
 *
 * NOT GUARANTEED: the order two concurrent callers write in. A caller only
 * reaches this queue after `buildModelsJsonFingerprint` has stat'ed
 * auth-profiles.json and models.json, and two calls issued in the same tick
 * resume from those stats in libuv completion order rather than in the order
 * they were made -- measured at roughly one inversion in a hundred on an idle
 * box, and far more often under a loaded test lane, which is how #670 surfaced.
 * `withConfigWriteLease` behaves the same way for the same reason (it awaits
 * `canonicalizeConfigPath` before taking its turn). Nothing in the runtime
 * depends on the order, because concurrent callers regenerate the same document
 * from the same live config; a caller that does care must await the first write
 * before starting the second.
 */
async function withModelsJsonWriteLock<T>(targetPath: string, run: () => Promise<T>): Promise<T> {
  const lockKey = path.resolve(targetPath);
  const prior = MODELS_JSON_WRITE_LOCKS.get(lockKey) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = prior.then(() => gate);
  MODELS_JSON_WRITE_LOCKS.set(lockKey, pending);
  try {
    await prior;
    return await run();
  } finally {
    release();
    if (MODELS_JSON_WRITE_LOCKS.get(lockKey) === pending) {
      MODELS_JSON_WRITE_LOCKS.delete(lockKey);
    }
  }
}

export async function ensurePlayerOneModelsJson(
  config?: PlayerOneConfig,
  agentDirOverride?: string,
): Promise<{ agentDir: string; wrote: boolean }> {
  const resolved = resolveModelsConfigInput(config);
  const cfg = resolved.config;
  syncConfiguredModelMetadata(cfg);
  const agentDir = agentDirOverride?.trim() ? agentDirOverride.trim() : resolvePlayerOneCodingAgentDir();
  const targetPath = path.join(agentDir, "models.json");
  const fingerprint = await buildModelsJsonFingerprint({
    config: cfg,
    sourceConfigForSecrets: resolved.sourceConfigForSecrets,
    agentDir,
  });
  const cached = MODELS_JSON_READY_CACHE.get(targetPath);
  if (cached) {
    const settled = await cached;
    if (settled.fingerprint === fingerprint) {
      await ensureModelsFileMode(targetPath);
      return settled.result;
    }
  }

  const pending = withModelsJsonWriteLock(targetPath, async () => {
    // Ensure config env vars (e.g. AWS_PROFILE, AWS_ACCESS_KEY_ID) are
    // are available to provider discovery without mutating process.env.
    const env = createConfigRuntimeEnv(cfg);
    const existingModelsFile = await readExistingModelsFile(targetPath);
    const plan = await planPlayerOneModelsJson({
      cfg,
      sourceConfigForSecrets: resolved.sourceConfigForSecrets,
      agentDir,
      env,
      existingRaw: existingModelsFile.raw,
      existingParsed: existingModelsFile.parsed,
    });

    if (plan.action === "skip") {
      return { fingerprint, result: { agentDir, wrote: false } };
    }

    if (plan.action === "noop") {
      await ensureModelsFileMode(targetPath);
      return { fingerprint, result: { agentDir, wrote: false } };
    }

    await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
    await writeModelsFileAtomic(targetPath, plan.contents);
    await ensureModelsFileMode(targetPath);
    // One greppable line per write. The writer is lazy per agent (it runs on
    // that agent's own turn, not on a catalogue flush), so this is the only
    // record of WHEN a given agent's file changed and which retired rows went.
    const dropped = plan.pruned.map((row) => `${row.provider}/${row.id}`);
    log.info(
      `models.json written: ${targetPath} (${dropped.length} retired curated row${dropped.length === 1 ? "" : "s"} dropped${dropped.length > 0 ? `: ${dropped.join(", ")}` : ""})`,
    );
    return { fingerprint, result: { agentDir, wrote: true } };
  });
  MODELS_JSON_READY_CACHE.set(targetPath, pending);
  try {
    const settled = await pending;
    return settled.result;
  } catch (error) {
    if (MODELS_JSON_READY_CACHE.get(targetPath) === pending) {
      MODELS_JSON_READY_CACHE.delete(targetPath);
    }
    throw error;
  }
}

async function resolveAgentDirsForModelsJsonCleanup(params: {
  agentDirs?: readonly string[];
  stateDir?: string;
}): Promise<string[]> {
  const dirs = new Set<string>();
  const add = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (trimmed) {
      dirs.add(path.resolve(trimmed));
    }
  };
  if (params.agentDirs) {
    for (const dir of params.agentDirs) {
      add(dir);
    }
    return [...dirs];
  }
  add(resolvePlayerOneCodingAgentDir());
  // In per-agent auth store mode (PLAYER_ONE_AUTH_SINGLE_STORE opted out or deferred),
  // callers only inspect the main/coding agent's auth store; another agent's store may
  // still hold an account for this provider, so limit pruning to the coding agent dir
  // rather than touching other agents' models.json files (T-1208 review P3-1).
  if (!isAuthSingleStoreEnabled()) {
    return [...dirs];
  }
  const stateDir = params.stateDir?.trim() ? path.resolve(params.stateDir.trim()) : resolveStateDir();
  add(path.join(stateDir, "agents", "default", "agent"));
  try {
    const cfg = loadConfig();
    const list = cfg.agents?.list;
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (!entry || typeof entry !== "object") {
          continue;
        }
        const rawDir = typeof entry.agentDir === "string" ? entry.agentDir.trim() : "";
        const agentDir = rawDir ? resolveUserPath(rawDir) : undefined;
        const agentId = typeof entry.id === "string" ? entry.id.trim() : "";
        if (agentDir) {
          add(agentDir);
          add(path.join(agentDir, "agent"));
        }
        if (agentId) {
          add(path.join(stateDir, "agents", agentId, "agent"));
        }
      }
    }
  } catch {
    // Config unreadable: fall back to default coding agent dir + filesystem scan.
  }
  try {
    // whole-scan: allowed because removeProviderFromModelsJson runs only on explicit provider disconnect/delete and N is bounded by the instance's local agent directories
    const entries = await fs.readdir(path.join(stateDir, "agents"), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      add(path.join(stateDir, "agents", entry.name, "agent"));
    }
  } catch {
    // agents directory does not exist yet
  }
  return [...dirs];
}

/**
 * Remove one or more disconnected providers' blocks from existing agent `models.json` files.
 *
 * Uses the same per-path write lock as `ensurePlayerOneModelsJson` and edits the existing
 * document directly so removal works even when regeneration would skip an empty provider set
 * (`models-config.plan.ts`). Clears the ready cache and the model catalogue cache when any
 * file changes. Never creates a `models.json` file where none exists.
 */
export async function removeProviderFromModelsJson(params: {
  providerIds: string | readonly string[];
  agentDirs?: readonly string[];
  stateDir?: string;
}): Promise<{ removedFrom: string[] }> {
  const rawIds = typeof params.providerIds === "string" ? [params.providerIds] : params.providerIds;
  const targetKeys = new Set(rawIds.map((id) => id.trim().toLowerCase()).filter((id) => id.length > 0));
  if (targetKeys.size === 0) {
    return { removedFrom: [] };
  }
  const agentDirs = await resolveAgentDirsForModelsJsonCleanup({
    agentDirs: params.agentDirs,
    stateDir: params.stateDir,
  });
  const removedFrom: string[] = [];
  for (const agentDir of agentDirs) {
    const targetPath = path.join(agentDir, "models.json");
    const removedKeys = await withModelsJsonWriteLock(targetPath, async () => {
      const existing = await readExistingModelsFile(targetPath);
      if (!existing.raw || !isRecord(existing.parsed) || !isRecord(existing.parsed.providers)) {
        return [] as string[];
      }
      const nextProviders: Record<string, unknown> = {};
      const dropped: string[] = [];
      for (const [key, value] of Object.entries(existing.parsed.providers)) {
        if (targetKeys.has(key.trim().toLowerCase())) {
          dropped.push(key);
        } else {
          nextProviders[key] = value;
        }
      }
      if (dropped.length === 0) {
        return dropped;
      }
      const nextContents = `${JSON.stringify({ ...existing.parsed, providers: nextProviders }, null, 2)}\n`;
      await writeModelsFileAtomic(targetPath, nextContents);
      await ensureModelsFileMode(targetPath);
      MODELS_JSON_READY_CACHE.delete(targetPath);
      MODELS_JSON_READY_CACHE.delete(path.resolve(targetPath));
      log.info(`models.json pruned: ${targetPath} (removed ${dropped.join(", ")})`);
      return dropped;
    });
    if (removedKeys.length > 0) {
      removedFrom.push(targetPath);
    }
  }
  if (removedFrom.length > 0) {
    try {
      const { resetModelCatalogCache } = await import("./model-catalog.js");
      resetModelCatalogCache();
    } catch {
      // Best-effort cache invalidation in isolated test harnesses.
    }
  }
  return { removedFrom };
}

export function resetModelsJsonReadyCacheForTest(): void {
  MODELS_JSON_READY_CACHE.clear();
}
