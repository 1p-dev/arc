// Planning and applying an import for an agent, through the page's own planner
// and background apply.
//
// Three things differ from the page:
//   - an agent's import always merges: this instance's own settings (the
//     `instance` part) are left out of every resolution and refused when asked
//     for, so a full backup merges into an instance in use. A later step may
//     let an agent restore a fresh instance whole: `agentAppliesInstance` is
//     the one place that decides it;
//   - an `agent` dependency the archive does not carry but this instance has
//     under the same id (the owning agent of every imported chat, `main` above
//     all) is mapped to the live one, the mapping the merge review asks the
//     operator to make by hand. Only agents: any other missing dependency the
//     agent maps explicitly, and an explicit `entityIdMap` entry always wins;
//   - an archive that says it carries secrets is refused unless its parts are
//     encrypted. The page encrypts every backup with secrets, so only a
//     hand-made archive meets the refusal, and it would otherwise write
//     credentials of its author's choosing into live rows.

import { getApplier } from "../apply.js";
import {
  INSTANCE_ENTITY_TYPE,
  type EntityTypeV7,
  type ImportPlanResponse,
  type ImportResolutionV7,
} from "../full-contracts.js";
import { planImportV7WithOperations, requirePreviewed, startApply } from "../import-background.js";
import { importStagingDir, isImportEncrypted, readMasterManifest } from "../import-staging.js";
import type { EntityDiff } from "../import-types.js";
import { getImport } from "../registry.js";
import { countsByKind, type KindCounts } from "./import-confirm-card.js";

export type AgentResolutionInput = {
  collisions?: "skip" | "overwrite";
  select?: string[];
  except?: string[];
  projectIdMap?: Record<string, string>;
  entityIdMap?: Record<string, string>;
};

export type AgentPlan = {
  plan: ImportPlanResponse;
  resolution: ImportResolutionV7;
  kinds: KindCounts;
  includesSecrets: boolean;
  /** The dependencies mapped to live agents for the caller. */
  autoMapped: Record<string, string>;
};

/** Why an agent's import was refused before any plan: the `instance` part asked for. */
export class AgentImportRefusal extends Error {
  readonly code: "instance_not_applied" | "invalid_choice";
  constructor(message: string, code: "instance_not_applied" | "invalid_choice" = "instance_not_applied") {
    super(message);
    this.name = "AgentImportRefusal";
    this.code = code;
  }
}

export const INSTANCE_REFUSAL =
  "An agent's import merges: this instance's own settings (the instance part) are never applied. Plan again without naming the instance part, and everything else in the backup merges.";

/**
 * Whether an agent may apply the `instance` part of this import, a full
 * restore. Never for now: an agent's import always merges. The wider agent
 * backup plan may allow it for a fresh instance here, and nowhere else.
 */
export function agentAppliesInstance(_importId: string): boolean {
  return false;
}

/** True for a `<type>:<id>` key of the `instance` type, however it is spaced or cased. */
function isInstanceKey(key: string): boolean {
  const type = key.split(":", 1)[0] ?? "";
  return type.trim().toLowerCase() === INSTANCE_ENTITY_TYPE;
}

/** Every item the archive holds, as `<type>:<id>`, from the previewed diff. */
function archiveKeysOf(importId: string): string[] {
  const diffJson = getImport(importId)?.diffJson;
  const diff = diffJson ? (JSON.parse(diffJson) as EntityDiff[]) : [];
  return diff.map((entity) => `${entity.type}:${entity.id}`);
}

/**
 * Each `except` key must name an item the archive holds, exactly as
 * `<type>:<id>`. The planner ignores any other key, so a kind on its own or a
 * pattern would leave the plan unchanged while the caller believes it was
 * left out: refused, naming the key.
 */
export function checkExceptKeys(except: readonly string[] | undefined, archiveKeys: ReadonlySet<string>): void {
  for (const key of except ?? []) {
    if (!archiveKeys.has(key)) {
      const shown = JSON.stringify(String(key).slice(0, 80));
      throw new AgentImportRefusal(
        `except names ${shown}, which is not an item in this backup: each except key is one item's exact <type>:<id>, as the plan lists it. A kind or a pattern leaves nothing out.`,
        "invalid_choice",
      );
    }
  }
}

/**
 * The page's resolution for an agent's choices. Unless the instance part may
 * be applied, every `instance` entity the archive holds is left out, and a
 * choice naming one (a selection, or either side of a mapping) is refused.
 */
export function resolutionFrom(
  input: AgentResolutionInput,
  merge: { instanceKeys: readonly string[] } | null = { instanceKeys: [] },
): ImportResolutionV7 {
  const named = [
    ...(input.select ?? []),
    ...Object.entries(input.entityIdMap ?? {}).flat(),
    ...Object.entries(input.projectIdMap ?? {}).flat(),
  ];
  if (merge && named.some(isInstanceKey)) {
    throw new AgentImportRefusal(INSTANCE_REFUSAL);
  }
  const instanceKeys = merge?.instanceKeys ?? [];
  const except = [...new Set([...(input.except ?? []), ...instanceKeys])];
  return {
    defaultCollision: input.collisions ?? "skip",
    selection: input.select && input.select.length > 0 ? { mode: "some", ids: input.select } : { mode: "all", except },
    missingDeps: "abort",
    ...(input.projectIdMap ? { projectIdMap: input.projectIdMap } : {}),
    ...(input.entityIdMap ? { entityIdMap: input.entityIdMap } : {}),
  };
}

const AUTO_MAPPED_TYPE: EntityTypeV7 = "agent";

function liveAgent(dependencyKey: string): string | null {
  const prefix = `${AUTO_MAPPED_TYPE}:`;
  if (!dependencyKey.startsWith(prefix)) {
    return null;
  }
  const id = dependencyKey.slice(prefix.length);
  try {
    return id && getApplier(AUTO_MAPPED_TYPE).exists(id) === true ? id : null;
  } catch {
    return null;
  }
}

/** Secrets travel only in an encrypted archive: a refusal reason, or null. */
export function secretsRefusal(facts: { includesSecrets: boolean; encrypted: boolean }): string | null {
  return facts.includesSecrets && !facts.encrypted
    ? "This archive says it carries secrets but is not encrypted. The Backups page encrypts every backup with secrets, so this one was not made by it; it is refused."
    : null;
}

/**
 * Plan, mapping each missing agent that is live here under its own id, then
 * plan once more with those mappings. The resolution returned is the one the
 * plan was built from: apply needs it again, with the digest.
 */
export function planWithLiveDependencies(importId: string, input: AgentResolutionInput): AgentPlan {
  // An unknown import, or one not yet previewed, says so: the choices are read
  // against its preview, which it does not have yet.
  requirePreviewed(importId);
  const archiveKeys = archiveKeysOf(importId);
  checkExceptKeys(input.except, new Set(archiveKeys));
  const mergeOnly = agentAppliesInstance(importId) ? null : { instanceKeys: archiveKeys.filter(isInstanceKey) };
  const merge = (choices: AgentResolutionInput): ImportResolutionV7 => resolutionFrom(choices, mergeOnly);
  let resolution = merge(input);
  let planned = planImportV7WithOperations(importId, resolution);
  const autoMapped: Record<string, string> = {};
  for (const warning of planned.response.warnings) {
    const key = warning.code === "missing_dependency" ? warning.dependencyKey : undefined;
    const agentId = key && !(key in (input.entityIdMap ?? {})) ? liveAgent(key) : null;
    if (key && agentId) {
      autoMapped[key] = agentId;
    }
  }
  if (Object.keys(autoMapped).length > 0) {
    resolution = merge({ ...input, entityIdMap: { ...autoMapped, ...input.entityIdMap } });
    planned = planImportV7WithOperations(importId, resolution);
  }
  // Whatever the choices, a plan that would still apply an `instance` entity
  // (a dependency, or a hand-made archive's) is refused before any card.
  if (
    mergeOnly &&
    planned.operations.some(
      (entity) => isInstanceKey(entity.sourceKey) && entity.operation !== "skip" && entity.operation !== "keep",
    )
  ) {
    throw new AgentImportRefusal(INSTANCE_REFUSAL);
  }
  // The flag apply hands the appliers, read where apply reads it: the staged
  // master manifest, not the summary beside it, which an archive could word differently.
  const includesSecrets = readMasterManifest(importStagingDir(importId))?.flags.includeSecrets === true; // secret-scan-ok: a flag name, not a credential
  return {
    plan: planned.response,
    resolution,
    kinds: countsByKind(planned.operations),
    includesSecrets,
    autoMapped,
  };
}

export async function applyPlanned(params: {
  importId: string;
  resolution: ImportResolutionV7;
  planDigest: string;
  includesSecrets: boolean;
  actor: string;
}): Promise<void> {
  // The page's apply door refuses anything but a previewed import; so does this one.
  if (getImport(params.importId)?.status !== "previewed") {
    throw new Error("import_not_previewed");
  }
  const refusal = secretsRefusal({
    includesSecrets: params.includesSecrets, // secret-scan-ok: a flag name, not a credential
    encrypted: isImportEncrypted(params.importId),
  });
  if (refusal) {
    throw new Error(refusal);
  }
  await startApply(params.importId, {
    resolution: params.resolution,
    planDigest: params.planDigest,
    actor: params.actor,
  });
}
