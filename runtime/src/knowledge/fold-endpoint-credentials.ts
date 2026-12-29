import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { playerOneStatePath, resolvePlayerOneConfigPath } from "../canon/paths.js";
import { readConfigFileSnapshotForWrite, writeConfigFile } from "../config/io.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getVaultInstallationProfile } from "../vault/installation-profile.js";
import { claimVaultMigration, completeVaultMigration, releaseVaultMigration } from "../vault/runtime.js";
import { findInstanceFoldEndpoint } from "./fold-instance-endpoints.js";
import { readFoldSourceCredential, setFoldSourceCredential } from "./fold-source-credentials.js";

export type ResolvedFoldEndpointCredential = {
  url: string;
  tokenVar: string;
  label?: string;
  credentialId: string;
  token: string;
};

export type FoldCredentialMigrationReport = {
  imported: number;
  alreadyImported: number;
  rotated: number;
  configValuesRemoved: number;
  dotenvValuesRemoved: number;
  externallyManagedNames: string[];
};

export const FOLD_ENDPOINT_CREDENTIAL_MIGRATION_ID = "fold-endpoint-credentials-v1";

type FoldConfig = {
  url: string | null;
  token: string | null;
};

type EndpointDescriptor = {
  url: string;
  tokenVar: string;
  label?: string;
  includeConfigToken: boolean;
};

type MigrationState = {
  endpoints: Map<string, ResolvedFoldEndpointCredential>;
  report: FoldCredentialMigrationReport;
};

/**
 * The narrow view this module needs of a config snapshot.
 *
 * It stays structural rather than binding `PlayerOneConfig` because `fold` is
 * not a declared key on that type: this module reads and unsets `fold.token`,
 * which the config layer carries as free-form structure. Reading it as a record
 * is what the plugin copy did too; only the two casts below are new, and they
 * sit at the boundary rather than through the file.
 */
type ConfigSnapshotForWrite = {
  snapshot: {
    valid: boolean;
    config: Record<string, unknown>;
  };
  writeOptions: Record<string, unknown>;
};

/**
 * The one-shot endpoint migration and the report it leaves behind, held on the
 * process rather than in module scope.
 *
 * Plugin code reaches this module through `player-one/plugin-sdk/player-one-fold`, which
 * the plugin loader evaluates in its own graph. Two module scopes would mean
 * two migrations and two reports: the second migration would scrub an already
 * scrubbed config and `.env`, and the report an operator is shown would depend
 * on which graph they happened to ask. The cross-process claim
 * (`claimVaultMigration`) guards `initialiseFoldEndpointCredentials`, but not
 * the lazy path through `resolveFoldEndpointCredential`, which builds the state
 * on first use.
 */
type FoldEndpointCredentialState = {
  migrationPromise: Promise<MigrationState> | null;
  latestReport: FoldCredentialMigrationReport | null;
};

const state = resolveGlobalSingleton<FoldEndpointCredentialState>(
  Symbol.for("player-one.knowledge.fold-endpoint-credentials.state"),
  () => ({ migrationPromise: null, latestReport: null }),
);

function createEmptyReport(): FoldCredentialMigrationReport {
  return {
    imported: 0,
    alreadyImported: 0,
    rotated: 0,
    configValuesRemoved: 0,
    dotenvValuesRemoved: 0,
    externallyManagedNames: [],
  };
}

function createEmptyState(): MigrationState {
  const report = createEmptyReport();
  state.latestReport = report;
  return { endpoints: new Map(), report };
}

function normaliseUrl(url: string): string {
  return url.trim().replace(/\/+$/u, "");
}

function endpointKey(url: string, tokenVar: string): string {
  return `${normaliseUrl(url)}\u0000${tokenVar.trim()}`;
}

function safeName(value: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/gu, "-")
    .slice(0, 80);
}

export function foldEndpointCredentialId(params: {
  url: string;
  source: "process-env" | "config";
  sourceName: string;
}): string {
  const digest = createHash("sha256").update(normaliseUrl(params.url)).digest("hex").slice(0, 16);
  return `endpoint:${digest}:${params.source}:${safeName(params.sourceName)}`;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseExtraEndpoints(): Array<{ url: string; tokenVar: string; label?: string }> {
  const raw = process.env.FOLD_ENDPOINTS?.trim();
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return [];
      }
      const record = entry as Record<string, unknown>;
      const url = nonEmpty(record.url);
      const tokenVar = nonEmpty(record.tokenVar);
      const label = nonEmpty(record.label);
      if (!url || !tokenVar) {
        return [];
      }
      return [{ url: normaliseUrl(url), tokenVar, ...(label ? { label } : {}) }];
    });
  } catch {
    return [];
  }
}

async function readFoldConfig(): Promise<{
  fold: FoldConfig;
  snapshot?: ConfigSnapshotForWrite;
}> {
  let rawFold: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(resolvePlayerOneConfigPath(), "utf8")) as Record<string, unknown>;
    const value = parsed.fold;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      rawFold = value as Record<string, unknown>;
    }
  } catch {
    // Missing or JSON5 config. The runtime reader below handles both when a
    // config value is needed; pure ENV setups avoid loading that wider graph.
  }
  let fold = { url: nonEmpty(rawFold.url), token: nonEmpty(rawFold.token) }; // secret-scan-ok
  if (!fold.url || fold.token) {
    try {
      const snapshot = (await readConfigFileSnapshotForWrite({
        writerLabel: "knowledge/fold-token-migration",
      })) as unknown as ConfigSnapshotForWrite;
      if (!snapshot.snapshot.valid) {
        return { fold };
      }
      const value = snapshot.snapshot.config.fold;
      const resolved =
        value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
      fold = { url: nonEmpty(resolved.url) ?? fold.url, token: nonEmpty(resolved.token) ?? fold.token }; // secret-scan-ok
      return { fold, snapshot };
    } catch {
      return { fold };
    }
  }
  return { fold };
}

async function ensureCandidate(params: {
  credentialId: string;
  token: string | null;
  report: FoldCredentialMigrationReport;
}): Promise<string | null> {
  const existing = await readFoldSourceCredential(params.credentialId);
  if (!params.token) {
    return existing;
  }
  if (existing === params.token) {
    params.report.alreadyImported += 1;
    return existing;
  }
  await setFoldSourceCredential(params.credentialId, params.token);
  const verified = await readFoldSourceCredential(params.credentialId);
  if (verified !== params.token) {
    throw new Error("fold_credential_migration_verification_failed");
  }
  if (existing === null) {
    params.report.imported += 1;
  } else {
    params.report.rotated += 1;
  }
  return verified;
}

async function resolveDescriptor(params: {
  descriptor: EndpointDescriptor;
  config: FoldConfig;
  report: FoldCredentialMigrationReport;
  migratedDotenvValues: Map<string, Set<string>>;
}): Promise<ResolvedFoldEndpointCredential | null> {
  const { descriptor } = params;
  const processId = foldEndpointCredentialId({
    url: descriptor.url,
    source: "process-env",
    sourceName: descriptor.tokenVar,
  });
  const processToken = nonEmpty(process.env[descriptor.tokenVar]); // secret-scan-ok
  const processValue = await ensureCandidate({
    credentialId: processId,
    token: processToken, // secret-scan-ok
    report: params.report,
  });
  if (processToken) {
    params.report.externallyManagedNames.push(descriptor.tokenVar);
    const values = params.migratedDotenvValues.get(descriptor.tokenVar) ?? new Set<string>();
    values.add(processToken);
    params.migratedDotenvValues.set(descriptor.tokenVar, values);
  }

  let configId: string | null = null;
  let configValue: string | null = null;
  if (descriptor.includeConfigToken) {
    configId = foldEndpointCredentialId({
      url: descriptor.url,
      source: "config",
      sourceName: "fold.token",
    });
    configValue = await ensureCandidate({
      credentialId: configId,
      token: params.config.token, // secret-scan-ok
      report: params.report,
    });
  }

  const selected = processValue
    ? { credentialId: processId, token: processValue } // secret-scan-ok
    : configId && configValue
      ? { credentialId: configId, token: configValue }
      : null;
  if (!selected) {
    return null;
  }
  return {
    url: normaliseUrl(descriptor.url),
    tokenVar: descriptor.tokenVar,
    ...(descriptor.label ? { label: descriptor.label } : {}),
    ...selected,
  };
}

function parseEnvAssignmentValue(raw: string): string {
  const value = raw.trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

async function scrubDotenv(valuesByName: Map<string, Set<string>>): Promise<number> {
  if (valuesByName.size === 0) {
    return 0;
  }
  const pathname = playerOneStatePath(".env");
  // Held as latin1, one character per byte, so the lines kept are written back
  // as they were in any encoding. Refusing a file that is not UTF-8 would fail
  // every Fold credential lookup, which runs this.
  let raw: string;
  try {
    raw = await readFile(pathname, "latin1");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0;
    }
    throw error;
  }
  let removed = 0;
  const next = raw.split(/\r?\n/u).filter((line) => {
    const text = Buffer.from(line, "latin1").toString("utf8");
    const match = text.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u);
    if (!match) {
      return true;
    }
    const values = valuesByName.get(match[1] ?? "");
    if (!values?.has(parseEnvAssignmentValue(match[2] ?? ""))) {
      return true;
    }
    removed += 1;
    return false;
  });
  if (removed === 0) {
    return 0;
  }
  const content = `${next.filter((line, index) => line || index < next.length - 1).join("\n")}\n`;
  const tempPath = `${pathname}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, content, { encoding: "latin1", mode: 0o600 });
  await rename(tempPath, pathname);
  return removed;
}

async function scrubConfigToken(params: { config: FoldConfig; snapshot?: ConfigSnapshotForWrite }): Promise<number> {
  if (!params.config.token || !params.snapshot) {
    return 0;
  }
  const fold = params.snapshot.snapshot.config.fold;
  const current =
    fold && typeof fold === "object" && !Array.isArray(fold) ? nonEmpty((fold as Record<string, unknown>).token) : null;
  if (current !== params.config.token) {
    return 0;
  }
  await writeConfigFile(
    params.snapshot.snapshot.config as unknown as Parameters<typeof writeConfigFile>[0],
    {
      ...params.snapshot.writeOptions,
      unsetPaths: [["fold", "token"]],
    } as Parameters<typeof writeConfigFile>[1],
  );
  return 1;
}

async function migrateConfiguredEndpoints(): Promise<MigrationState> {
  const read = await readFoldConfig();
  const defaultUrl = nonEmpty(process.env.FOLD_URL) ?? read.fold.url;
  const descriptors: EndpointDescriptor[] = [];
  if (defaultUrl) {
    descriptors.push({
      url: normaliseUrl(defaultUrl),
      tokenVar: "FOLD_TOKEN",
      label: "local",
      includeConfigToken: true,
    });
  }
  for (const endpoint of parseExtraEndpoints()) {
    if (
      descriptors.some(
        (existing) => endpointKey(existing.url, existing.tokenVar) === endpointKey(endpoint.url, endpoint.tokenVar),
      )
    ) {
      continue;
    }
    descriptors.push({ ...endpoint, includeConfigToken: false });
  }

  const report = createEmptyReport();
  const migratedDotenvValues = new Map<string, Set<string>>();
  const endpoints = new Map<string, ResolvedFoldEndpointCredential>();
  for (const descriptor of descriptors) {
    const resolved = await resolveDescriptor({
      descriptor,
      config: read.fold,
      report,
      migratedDotenvValues,
    });
    if (resolved) {
      endpoints.set(endpointKey(resolved.url, resolved.tokenVar), resolved);
    }
  }

  const preserveLegacySources =
    getVaultInstallationProfile({ stateDir: playerOneStatePath() }).profile === "legacy-compatible";
  if (!preserveLegacySources && read.fold.token && defaultUrl) {
    const configId = foldEndpointCredentialId({
      url: defaultUrl,
      source: "config",
      sourceName: "fold.token",
    });
    if (await readFoldSourceCredential(configId)) {
      report.configValuesRemoved = await scrubConfigToken({
        config: read.fold,
        snapshot: read.snapshot,
      });
    }
  }
  report.dotenvValuesRemoved = preserveLegacySources ? 0 : await scrubDotenv(migratedDotenvValues);
  report.externallyManagedNames = [...new Set(report.externallyManagedNames)].toSorted();
  state.latestReport = report;
  return { endpoints, report };
}

async function migrateConfiguredEndpointsOnce(): Promise<MigrationState> {
  const claim = await claimVaultMigration(FOLD_ENDPOINT_CREDENTIAL_MIGRATION_ID);
  if (claim.status === "complete" || claim.status === "busy") {
    return createEmptyState();
  }
  let release = true;
  try {
    const state = await migrateConfiguredEndpoints();
    await completeVaultMigration(FOLD_ENDPOINT_CREDENTIAL_MIGRATION_ID, claim.token);
    release = false;
    return state;
  } finally {
    if (release) {
      await releaseVaultMigration(FOLD_ENDPOINT_CREDENTIAL_MIGRATION_ID, claim.token).catch(() => undefined);
    }
  }
}

export async function initialiseFoldEndpointCredentials(): Promise<FoldCredentialMigrationReport> {
  if (!state.migrationPromise) {
    state.migrationPromise = migrateConfiguredEndpointsOnce().catch((error) => {
      state.migrationPromise = null;
      throw error;
    });
  }
  return (await state.migrationPromise).report;
}

export async function resolveFoldEndpointCredential(params: {
  url: string;
  tokenVar: string;
  label?: string;
}): Promise<ResolvedFoldEndpointCredential | null> {
  const migration = await (state.migrationPromise ?? (state.migrationPromise = migrateConfiguredEndpoints()));
  const key = endpointKey(params.url, params.tokenVar);
  const cached = migration.endpoints.get(key);
  if (cached) {
    return cached;
  }

  const read = await readFoldConfig();
  const report = migration.report;
  const migratedDotenvValues = new Map<string, Set<string>>();
  const includeConfigToken =
    params.tokenVar === "FOLD_TOKEN" &&
    Boolean(read.fold.url && normaliseUrl(read.fold.url) === normaliseUrl(params.url));
  const resolved = await resolveDescriptor({
    descriptor: {
      url: normaliseUrl(params.url),
      tokenVar: params.tokenVar,
      ...(params.label ? { label: params.label } : {}),
      includeConfigToken,
    },
    config: read.fold,
    report,
    migratedDotenvValues,
  });
  if (resolved) {
    migration.endpoints.set(key, resolved);
  }
  if (getVaultInstallationProfile({ stateDir: playerOneStatePath() }).profile !== "legacy-compatible") {
    if (read.fold.token && includeConfigToken) {
      report.configValuesRemoved += await scrubConfigToken({
        config: read.fold,
        snapshot: read.snapshot,
      });
    }
    report.dotenvValuesRemoved += await scrubDotenv(migratedDotenvValues);
  }
  report.externallyManagedNames = [...new Set(report.externallyManagedNames)].toSorted();
  state.latestReport = report;
  return resolved;
}

/**
 * The credential this instance holds for one of its OWN Fold endpoints.
 *
 * Null for a Fold belonging to somebody else: there is nothing to fall back on
 * there, and a captured credential is the only way in. This is what lets a
 * custom source pointing at our own sidecar open without a capture -- the
 * instance is already authenticated to that endpoint, and asking an operator to
 * paste a key we hold is how the trigger chat of 2026-09-03 dead-ended.
 */
export async function resolveFoldEndpointCredentialForUrl(
  url: string | null | undefined,
): Promise<ResolvedFoldEndpointCredential | null> {
  const descriptor = findInstanceFoldEndpoint(url);
  return descriptor ? resolveFoldEndpointCredential(descriptor) : null;
}

export async function resolveDefaultFoldEndpointCredential(): Promise<ResolvedFoldEndpointCredential | null> {
  const read = await readFoldConfig();
  const url = nonEmpty(process.env.FOLD_URL) ?? read.fold.url;
  if (!url) {
    return null;
  }
  return resolveFoldEndpointCredential({ url, tokenVar: "FOLD_TOKEN", label: "local" });
}

export function getFoldCredentialMigrationReport(): FoldCredentialMigrationReport | null {
  return state.latestReport ? structuredClone(state.latestReport) : null;
}

export function resetFoldEndpointCredentialsForTests(): void {
  state.migrationPromise = null;
  state.latestReport = null;
}
