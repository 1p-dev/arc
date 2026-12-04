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
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolvePlayerOneCodingAgentDir } from "./agent-paths.js";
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
  const prior = MODELS_JSON_WRITE_LOCKS.get(targetPath) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = prior.then(() => gate);
  MODELS_JSON_WRITE_LOCKS.set(targetPath, pending);
  try {
    await prior;
    return await run();
  } finally {
    release();
    if (MODELS_JSON_WRITE_LOCKS.get(targetPath) === pending) {
      MODELS_JSON_WRITE_LOCKS.delete(targetPath);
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

export function resetModelsJsonReadyCacheForTest(): void {
  MODELS_JSON_READY_CACHE.clear();
}
