/**
 * Persistent secret store for dynamic tools.
 *
 * Unlike `vault.ts` (in-memory, 2-min TTL, for user-submitted transient
 * values), this store holds long-lived API keys that main provisions once
 * and the dynamic-tool executor resolves each invocation.
 *
 * Security model:
 * - File lives under `<stateDir>/tool-secrets.json`, mode 0600.
 * - Gateway user owns it; sandbox uids cannot read it (mode 700 $HOME).
 * - Secrets are never exposed to sandboxed agents -- they reach the
 *   executor only through the `resolveSecrets()` function below, called
 *   from within the plugin process on behalf of the tool invocation.
 * - `listSecretNames()` returns names only, never values.
 */

import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import { getStateDir } from "../tools/debug-utils.js";

interface SecretEntry {
  value: string;
  createdAt: string;
  lastUsedAt: string | null;
  createdBy: string;
  description?: string;
}

type SecretMap = Record<string, SecretEntry>;

let _cache: SecretMap | null = null;

function filePath(): string {
  return path.join(getStateDir(), "tool-secrets.json");
}

function readSync(): SecretMap {
  try {
    const raw = fs.readFileSync(filePath(), "utf-8");
    const parsed = JSON.parse(raw) as { secrets?: SecretMap };
    return parsed.secrets ?? {};
  } catch {
    return {};
  }
}

async function readAsync(): Promise<SecretMap> {
  try {
    const raw = await fsp.readFile(filePath(), "utf-8");
    const parsed = JSON.parse(raw) as { secrets?: SecretMap };
    return parsed.secrets ?? {};
  } catch {
    return {};
  }
}

async function writeAsync(map: SecretMap): Promise<void> {
  const p = filePath();
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, JSON.stringify({ secrets: map }, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
  try {
    await fsp.chmod(p, 0o600);
  } catch {
    // Best-effort on Windows / non-POSIX; the initial write mode already applied where supported.
  }
}

export function loadSecretStoreCache(): void {
  _cache = readSync();
}

/** Check whether a secret exists without exposing the value. */
export function hasSecret(name: string): boolean {
  if (_cache === null) loadSecretStoreCache();
  return Object.prototype.hasOwnProperty.call(_cache ?? {}, name);
}

/** List names only; never values. Safe to return to any RPC. */
export function listSecretNames(): Array<{ name: string; createdAt: string; lastUsedAt: string | null; description?: string }> {
  if (_cache === null) loadSecretStoreCache();
  const entries = Object.entries(_cache ?? {});
  return entries.map(([name, entry]) => ({
    name,
    createdAt: entry.createdAt,
    lastUsedAt: entry.lastUsedAt,
    ...(entry.description !== undefined && { description: entry.description }),
  }));
}

/**
 * Resolve a batch of secrets by name. Returns a map name->value for the ones
 * found; names not present are omitted (caller decides whether that's fatal).
 * Updates `lastUsedAt` asynchronously -- we don't await it to avoid adding
 * latency to every tool invocation.
 */
export function resolveSecrets(names: string[]): Record<string, string> {
  if (_cache === null) loadSecretStoreCache();
  const out: Record<string, string> = {};
  const now = new Date().toISOString();
  const touched: string[] = [];
  for (const name of names) {
    const entry = _cache?.[name];
    if (!entry) continue;
    out[name] = entry.value;
    if (entry.lastUsedAt !== now) {
      entry.lastUsedAt = now;
      touched.push(name);
    }
  }
  if (touched.length > 0) {
    // Fire and forget -- lastUsedAt is not load-bearing.
    void writeAsync({ ..._cache });
  }
  return out;
}

export async function setSecret(params: {
  name: string;
  value: string;
  createdBy: string;
  description?: string;
}): Promise<void> {
  const { name, value, createdBy, description } = params;
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(name)) {
    throw new Error(`invalid secret name '${name}' (must match /^[a-z][a-z0-9_]{1,63}$/)`);
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("secret value must be a non-empty string");
  }
  const map = await readAsync();
  const existing = map[name];
  map[name] = {
    value,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    lastUsedAt: existing?.lastUsedAt ?? null,
    createdBy,
    ...(description !== undefined && { description }),
  };
  await writeAsync(map);
  _cache = map;
}

export async function deleteSecret(name: string): Promise<boolean> {
  const map = await readAsync();
  if (!(name in map)) return false;
  delete map[name];
  await writeAsync(map);
  _cache = map;
  return true;
}
