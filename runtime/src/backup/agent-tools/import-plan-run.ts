// Planning and applying an import for an agent, through the page's own planner
// and background apply.
//
// Two things differ from the page:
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
import type { EntityTypeV7, ImportPlanResponse, ImportResolutionV7 } from "../full-contracts.js";
import { planImportV7WithOperations, startApply } from "../import-background.js";
import { importStagingDir, isImportEncrypted, readMasterManifest } from "../import-staging.js";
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

export function resolutionFrom(input: AgentResolutionInput): ImportResolutionV7 {
  return {
    defaultCollision: input.collisions ?? "skip",
    selection:
      input.select && input.select.length > 0
        ? { mode: "some", ids: input.select }
        : { mode: "all", except: input.except ?? [] },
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
  let resolution = resolutionFrom(input);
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
    resolution = resolutionFrom({ ...input, entityIdMap: { ...autoMapped, ...input.entityIdMap } });
    planned = planImportV7WithOperations(importId, resolution);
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
