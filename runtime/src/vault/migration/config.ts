import { LEGACY_CONFIG_VAULT_SOURCE_TYPE } from "../../canon/legacy-names.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { coerceSecretRef } from "../../config/types.secrets.js";
import { runSecretsApply, type SecretsApplyResult } from "../../secrets/apply.js";
import type { SecretsApplyPlan, SecretsPlanTarget } from "../../secrets/plan.js";
import { discoverConfigSecretTargets } from "../../secrets/target-registry.js";
import { vaultConsumerForSecretPath } from "../../secrets/vault-resolution.js";
import type { VaultService } from "../service.js";
import type { VaultAuthorizationContext, VaultItemKind } from "../types.js";
import { findImportedCandidateItem, importVaultMigrationCandidate } from "./import.js";
import type { VaultMigrationCandidate, VaultMigrationImportResult, VaultMigrationScanResult } from "./types.js";

export type ConfigMigrationRuntime = {
  service: VaultService;
  context: VaultAuthorizationContext;
  config: PlayerOneConfig;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  generatedBy?: SecretsApplyPlan["generatedBy"];
};

type ConfigCandidate = {
  candidate: VaultMigrationCandidate;
  planTarget: Omit<SecretsPlanTarget, "ref">;
};

const SECRET_LIKE_SKILL_ENV_NAME =
  /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASS(?:PHRASE|WORD)?|PRIVATE_?KEY|CREDENTIALS?)(?:$|_)/i;
const LEGACY_MEMORY_ENV_NAMES = new Set([
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "VOYAGE_API_KEY",
  "MISTRAL_API_KEY",
]);
const MAX_CONFIG_MIGRATION_MATERIAL_BYTES = 1024 * 1024;
/** The source type a value imported from the config file is stamped with; its id is `<type>:<path>`. */
const CONFIG_SOURCE_TYPE = "player-one-config";

function isMigratableConfigTarget(path: string, targetId: string): boolean {
  if (targetId !== "skills.entries.*.env.*") {
    return true;
  }
  return SECRET_LIKE_SKILL_ENV_NAME.test(path.split(".").at(-1) ?? "");
}

function inferKind(path: string, value: unknown): VaultItemKind {
  if (typeof value === "object" && value !== null) {
    return "credential-bundle";
  }
  const normalized = path.toLocaleLowerCase();
  if (normalized.includes("private") || normalized.includes("identity")) {
    return "private-key";
  }
  if (normalized.includes("certificate")) {
    return "certificate";
  }
  if (normalized.includes("password")) {
    return "password";
  }
  if (normalized.includes("token") || normalized.includes("apikey") || normalized.includes("secret")) {
    return "api-key";
  }
  return "secret-text";
}

function materialForValue(value: unknown): Buffer | undefined {
  if (typeof value === "string") {
    return value.trim() ? Buffer.from(value, "utf8") : undefined;
  }
  if (value && typeof value === "object") {
    return Buffer.from(JSON.stringify(value), "utf8");
  }
  return undefined;
}

function isEmptyOptionalValue(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim().length === 0);
}

function discoverConfigCandidates(
  config: PlayerOneConfig,
  env: NodeJS.ProcessEnv,
): {
  candidates: ConfigCandidate[];
  unknown: VaultMigrationScanResult["unknown"];
} {
  const candidates: ConfigCandidate[] = [];
  const unknown: VaultMigrationScanResult["unknown"] = [];
  const defaults = config.secrets?.defaults;
  for (const target of discoverConfigSecretTargets(config)) {
    if (!isMigratableConfigTarget(target.path, target.entry.id)) {
      continue;
    }
    if (coerceSecretRef(target.refValue, defaults) || coerceSecretRef(target.value, defaults)) {
      continue;
    }
    const legacyMemoryEnvName =
      target.path.includes(".memorySearch.remote.apiKey") &&
      typeof target.value === "string" &&
      LEGACY_MEMORY_ENV_NAMES.has(target.value.trim())
        ? target.value.trim()
        : undefined;
    const sourceValue = legacyMemoryEnvName ? env[legacyMemoryEnvName] : target.value;
    const material = materialForValue(sourceValue);
    const sourceId = `${CONFIG_SOURCE_TYPE}:${target.path}`;
    if (!material && !legacyMemoryEnvName && isEmptyOptionalValue(target.value)) {
      continue;
    }
    if (!material || material.length > MAX_CONFIG_MIGRATION_MATERIAL_BYTES) {
      unknown.push({
        sourceId,
        sourceType: CONFIG_SOURCE_TYPE,
        sourceName: target.path,
        status: "review-required",
      });
      continue;
    }
    const consumer = vaultConsumerForSecretPath(target.path);
    const provider = target.providerId ?? consumer;
    const candidate: VaultMigrationCandidate = {
      sourceId,
      sourceType: CONFIG_SOURCE_TYPE,
      sourceName: target.path,
      title: target.path,
      kind: inferKind(target.path, target.value),
      providers: [provider],
      consumers: [consumer],
      precedence: 0,
      status: "ready",
      tokenCredential: /token/i.test(target.path), // secret-scan-ok
      oauthCredential: false,
      material,
      // An older build filed the same value under its own spelling.
      legacySourceIds: [`${LEGACY_CONFIG_VAULT_SOURCE_TYPE}:${target.path}`],
    };
    Object.defineProperty(candidate, "material", { value: material, enumerable: false });
    candidates.push({
      candidate,
      planTarget: {
        type: target.entry.targetType,
        path: target.path,
        pathSegments: target.pathSegments,
        providerId: target.providerId,
        accountId: target.accountId,
      },
    });
  }
  return { candidates, unknown };
}

function importSummary(records: VaultMigrationImportResult["records"]): VaultMigrationImportResult["summary"] {
  return {
    imported: records.filter((record) => record.status === "imported").length,
    "already-imported": records.filter((record) => record.status === "already-imported").length,
    rotated: records.filter((record) => record.status === "rotated").length,
    failed: records.filter((record) => record.status === "failed").length,
  };
}

export async function scanPlayerOneConfigMigration(runtime: ConfigMigrationRuntime): Promise<VaultMigrationScanResult> {
  const discovered = discoverConfigCandidates(runtime.config, runtime.env ?? process.env);
  for (const { candidate } of discovered.candidates) {
    if (await findImportedCandidateItem(runtime.service, runtime.context, candidate)) {
      candidate.status = "already-imported";
    }
  }
  const reports = discovered.candidates.map(({ candidate }) => {
    const {
      material: _material,
      legacySourceIds: _legacySourceIds,
      tokenCredential: _tokenCredential, // secret-scan-ok
      oauthCredential: _oauthCredential, // secret-scan-ok
      ...report
    } = candidate;
    return report;
  });
  return {
    candidates: reports,
    unknown: discovered.unknown,
    summary: {
      ready: reports.filter((candidate) => candidate.status === "ready").length,
      alreadyImported: reports.filter((candidate) => candidate.status === "already-imported").length,
      conflicts: 0,
      duplicates: 0,
      reviewRequired: discovered.unknown.length,
    },
  };
}

export async function importPlayerOneConfigMigration(
  runtime: ConfigMigrationRuntime,
): Promise<VaultMigrationImportResult> {
  const { candidates } = discoverConfigCandidates(runtime.config, runtime.env ?? process.env);
  const records: VaultMigrationImportResult["records"] = [];
  for (const { candidate } of candidates) {
    records.push(await importVaultMigrationCandidate(runtime, candidate));
  }
  return { records, summary: importSummary(records) };
}

export async function cutoverPlayerOneConfigMigration(
  runtime: ConfigMigrationRuntime,
): Promise<{ imported: VaultMigrationImportResult; applied: SecretsApplyResult | null }> {
  const { candidates } = discoverConfigCandidates(runtime.config, runtime.env ?? process.env);
  const records: VaultMigrationImportResult["records"] = [];
  const targets: SecretsPlanTarget[] = [];
  for (const { candidate, planTarget } of candidates) {
    const record = await importVaultMigrationCandidate(runtime, candidate);
    records.push(record);
    if (record.ref && record.status !== "failed") {
      targets.push({ ...planTarget, ref: record.ref });
    }
  }
  const imported = { records, summary: importSummary(records) };
  if (targets.length === 0) {
    return { imported, applied: null };
  }
  const plan: SecretsApplyPlan = {
    version: 1,
    protocolVersion: 1,
    generatedAt: new Date((runtime.now ?? Date.now)()).toISOString(),
    generatedBy: runtime.generatedBy ?? "manual",
    targets,
    options: {
      scrubEnv: false,
      scrubAuthProfilesForProviderTargets: false,
      scrubLegacyAuthJson: false,
    },
  };
  const applied = await runSecretsApply({
    plan,
    env: runtime.env ?? process.env,
    write: true,
    expectedSourceConfig: runtime.config,
  });
  return { imported, applied };
}
