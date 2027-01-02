/**
 * One-time upgrade migration: backfill explicit Vault `discover` and `use`
 * grants for existing accepted Flowdown builds that declare connected-account
 * (`connectionRef`) bindings.
 *
 * Existing builds accepted before flow principals required an explicit Vault
 * grant keep access to the connected accounts they already bind in their own
 * project. New flows or newly added connections created after upgrade do not
 * receive automatic grants and wait for operator approval in Vault.
 *
 * Atomicity and deferral:
 * - `prepare` is read-only. If no live accepted build declares a `connectionRef`,
 *   it returns immediately without opening Vault.
 * - If Vault is locked or unavailable during boot while eligible flows exist,
 *   `prepare` captures the boot-time candidate set into a deferred snapshot
 *   persisted write-once by the runner so retry after unlock evaluates only
 *   the pre-upgrade builds captured on initial deferral, without marking it
 *   done or failing startup.
 * - `run` writes each missing grant idempotently through `VaultService` right
 *   before the runner commits the `player_one_meta` marker.
 * - `verify` reads live grants from `VaultService` rather than a cached flag.
 */

import type { DatabaseSync } from "node:sqlite";
import { BROKERED_PENDING_TAG } from "../connections/brokered/bundle.js";
import type { FlowArtifactSpec } from "../flowdown/builds/artifact-spec.js";
import { checkFlowExecutionProjectBinding } from "../flowdown/builds/execution-project.js";
import { readFlowBuildVaultBindings } from "../flowdown/runtime/vault-binding-defs.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { flowProjectEntityId, listProjectsForEntity } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { flowConnectionPrincipalId, isKnownConnectedAccountAdapter } from "../vault/flow-connection-grant.js";
import { getVaultService } from "../vault/runtime.js";
import { VaultAccessDeniedError, type VaultService } from "../vault/service.js";
import { VaultLockedError } from "../vault/store.js";
import type { VaultAuthorizationContext, VaultGrant, VaultStoredItem } from "../vault/types.js";
import type { PlayerOneMigration, PlayerOneMigrationContext, PlayerOneMigrationLogger } from "./types.js";

export const BACKFILL_FLOW_CONNECTION_GRANTS_ID = "2026-12-23-backfill-flow-connection-grants";

const MIGRATION_MANAGEMENT_CONTEXT: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "migration:flow-connection-grants",
  consumer: "connections",
  purpose: "preserve existing flow access to connected accounts on upgrade",
  operator: true,
};

type LiveFlowBuildRow = {
  id: string;
  workspaceId: string;
  flowName: string;
  executionProjectId: string | null;
  supersededAt: string | null;
  artifact: string | null;
};

type LiveFlowBuildSummaryRow = {
  id: string;
  executionProjectId: string | null;
  supersededAt: string | null;
};

type FlowConnectionCandidate = {
  buildId: string;
  workspaceId: string;
  flowName: string;
  principalId: string;
  itemId: string;
  adapter: string;
  allowedProjectIds: Set<string>;
};

type SerializedDeferredCandidate = {
  buildId: string;
  workspaceId: string;
  flowName: string;
  principalId: string;
  itemId: string;
  adapter: string;
  allowedProjectIds: string[];
};

type SerializedDeferredSnapshot = {
  version: 1;
  candidates: SerializedDeferredCandidate[];
};

type BackfillGrantTarget = {
  item: VaultStoredItem;
  principalId: string;
  projectId: string;
};

type Prepared =
  | {
      status: "ready";
      vault: VaultService | null;
      targets: BackfillGrantTarget[];
      alreadyGranted: number;
      skippedDenied: number;
      skippedIneligible: number;
    }
  | {
      status: "deferred";
      reason: string;
      snapshotJson: string;
    };

export type BackfillFlowConnectionGrantsDeps = {
  orchestrationDb: () => DatabaseSync;
  getVaultService: () => Promise<VaultService>;
  listFlowProjectIds: (workspaceId: string, flowName: string) => string[];
  checkExecutionProjectBinding?: (build: {
    workspaceId: string;
    flowName: string;
    executionProjectId: string | null;
  }) => { ok: boolean };
  now?: () => number;
};

const defaultDeps: BackfillFlowConnectionGrantsDeps = {
  orchestrationDb: () => getOrchestrationDb(),
  getVaultService: () => getVaultService(),
  listFlowProjectIds: (workspaceId, flowName) =>
    listProjectsForEntity("flow", flowProjectEntityId(workspaceId, flowName)).map((project) => project.id),
  checkExecutionProjectBinding: (build) => checkFlowExecutionProjectBinding(build),
  now: () => Date.now(),
};

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName) as
    | { ok?: unknown }
    | undefined;
  return row?.ok === 1;
}

function collectLiveFlowConnectionCandidates(
  orchDb: DatabaseSync,
  listFlowProjectIds: (workspaceId: string, flowName: string) => string[],
  checkBinding:
    | ((build: { workspaceId: string; flowName: string; executionProjectId: string | null }) => { ok: boolean })
    | undefined,
  log: PlayerOneMigrationLogger,
): FlowConnectionCandidate[] {
  if (!tableExists(orchDb, "flow_builds")) {
    return [];
  }
  const rows = orchDb
    .prepare(
      `SELECT id, workspaceId, flowName, executionProjectId, supersededAt, artifact
         FROM flow_builds
        WHERE status = 'built' AND retiredAt IS NULL AND COALESCE(artifactAvailable, 1) = 1
        ORDER BY workspaceId, flowName, COALESCE(acceptedRevision, 0) DESC, createdAt DESC, id DESC`,
    )
    .all() as LiveFlowBuildRow[];

  const seenFlows = new Set<string>();
  const byKey = new Map<string, FlowConnectionCandidate>();

  for (const row of rows) {
    const buildId = typeof row.id === "string" ? row.id.trim() : "";
    const workspaceId = typeof row.workspaceId === "string" ? row.workspaceId.trim() : "";
    const flowName = typeof row.flowName === "string" ? row.flowName.trim() : "";
    if (!buildId || !workspaceId || !flowName) {
      continue;
    }
    const flowKey = `${workspaceId}\0${flowName}`;
    if (seenFlows.has(flowKey)) {
      continue;
    }
    seenFlows.add(flowKey);
    if (row.supersededAt != null) {
      continue;
    }

    let artifact: FlowArtifactSpec;
    try {
      artifact = JSON.parse(row.artifact || "{}") as FlowArtifactSpec;
    } catch {
      log.warn(`${BACKFILL_FLOW_CONNECTION_GRANTS_ID}: skipped build ${row.id} with unreadable artifact JSON`);
      continue;
    }

    let bindings: ReturnType<typeof readFlowBuildVaultBindings>;
    try {
      bindings = readFlowBuildVaultBindings(artifact);
    } catch (error) {
      log.warn(
        `${BACKFILL_FLOW_CONNECTION_GRANTS_ID}: skipped build ${row.id} with unreadable bindings (${error instanceof Error ? error.message : String(error)})`,
      );
      continue;
    }

    const connectionBindings = bindings.filter((binding) => Boolean(binding.connectionRef));
    if (connectionBindings.length === 0) {
      continue;
    }

    const allowedProjectIds = new Set<string>();
    const executionProjectId = typeof row.executionProjectId === "string" ? row.executionProjectId.trim() : "";
    if (executionProjectId) {
      // A sealed executionProjectId is the sole project this build could ever
      // execute under; project links are visibility-only and must never widen
      // its grants on upgrade. Skip if the execution project binding is no
      // longer valid.
      if (checkBinding) {
        try {
          if (!checkBinding({ workspaceId, flowName, executionProjectId }).ok) {
            continue;
          }
        } catch {
          // If the project store cannot be read in an isolated environment,
          // keep the build restricted strictly to its sealed executionProjectId.
        }
      }
      allowedProjectIds.add(executionProjectId);
    } else {
      try {
        for (const projectId of listFlowProjectIds(workspaceId, flowName)) {
          const trimmed = projectId?.trim();
          if (trimmed) {
            allowedProjectIds.add(trimmed);
          }
        }
      } catch {
        // Fall back to default project when links cannot be read.
      }
      if (allowedProjectIds.size === 0) {
        allowedProjectIds.add(DEFAULT_PROJECT_ID);
      }
    }

    const principalId = flowConnectionPrincipalId(workspaceId, flowName);
    for (const binding of connectionBindings) {
      const ref = binding.connectionRef;
      if (!ref) {
        continue;
      }
      const key = `${principalId}\0${ref.id}\0${ref.adapter}`;
      const existing = byKey.get(key);
      if (existing) {
        for (const projectId of allowedProjectIds) {
          existing.allowedProjectIds.add(projectId);
        }
        continue;
      }
      byKey.set(key, {
        buildId,
        workspaceId,
        flowName,
        principalId,
        itemId: ref.id,
        adapter: ref.adapter,
        allowedProjectIds: new Set(allowedProjectIds),
      });
    }
  }

  return [...byKey.values()];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`invalid deferred backfill snapshot: ${field}`);
  }
  return value.trim();
}

function serializeDeferredSnapshot(candidates: readonly FlowConnectionCandidate[]): string {
  const payload: SerializedDeferredSnapshot = {
    version: 1,
    candidates: candidates.map((candidate) => ({
      buildId: candidate.buildId,
      workspaceId: candidate.workspaceId,
      flowName: candidate.flowName,
      principalId: candidate.principalId,
      itemId: candidate.itemId,
      adapter: candidate.adapter,
      allowedProjectIds: [...candidate.allowedProjectIds].toSorted((left, right) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    })),
  };
  return JSON.stringify(payload);
}

function parseDeferredSnapshot(raw: string): FlowConnectionCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("invalid deferred backfill snapshot: unreadable JSON");
  }
  if (!isPlainRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.candidates)) {
    throw new Error("invalid deferred backfill snapshot: unsupported shape");
  }
  const result: FlowConnectionCandidate[] = [];
  for (const entry of parsed.candidates) {
    if (!isPlainRecord(entry)) {
      throw new Error("invalid deferred backfill snapshot: malformed candidate");
    }
    const buildId = requireNonEmptyString(entry.buildId, "buildId");
    const workspaceId = requireNonEmptyString(entry.workspaceId, "workspaceId");
    const flowName = requireNonEmptyString(entry.flowName, "flowName");
    const principalId = requireNonEmptyString(entry.principalId, "principalId");
    if (principalId !== flowConnectionPrincipalId(workspaceId, flowName)) {
      throw new Error("invalid deferred backfill snapshot: mismatched principalId");
    }
    const itemId = requireNonEmptyString(entry.itemId, "itemId");
    const adapter = requireNonEmptyString(entry.adapter, "adapter");
    if (!Array.isArray(entry.allowedProjectIds) || entry.allowedProjectIds.length === 0) {
      throw new Error("invalid deferred backfill snapshot: allowedProjectIds");
    }
    const allowedProjectIds = new Set<string>();
    for (const projectId of entry.allowedProjectIds) {
      allowedProjectIds.add(requireNonEmptyString(projectId, "allowedProjectIds[]"));
    }
    result.push({
      buildId,
      workspaceId,
      flowName,
      principalId,
      itemId,
      adapter,
      allowedProjectIds,
    });
  }
  return result;
}

function filterStillLiveFrozenCandidates(
  orchDb: DatabaseSync,
  frozenCandidates: readonly FlowConnectionCandidate[],
  checkBinding:
    | ((build: { workspaceId: string; flowName: string; executionProjectId: string | null }) => { ok: boolean })
    | undefined,
): FlowConnectionCandidate[] {
  if (frozenCandidates.length === 0 || !tableExists(orchDb, "flow_builds")) {
    return [];
  }
  const latestQuery = orchDb.prepare(
    `SELECT id, executionProjectId, supersededAt
       FROM flow_builds
      WHERE workspaceId = ?
        AND flowName = ?
        AND status = 'built'
        AND retiredAt IS NULL
        AND COALESCE(artifactAvailable, 1) = 1
      ORDER BY COALESCE(acceptedRevision, 0) DESC, createdAt DESC, id DESC
      LIMIT 1`,
  );
  const latestByFlow = new Map<string, LiveFlowBuildSummaryRow | null>();
  const surviving: FlowConnectionCandidate[] = [];

  for (const candidate of frozenCandidates) {
    const flowKey = `${candidate.workspaceId}\0${candidate.flowName}`;
    let latest = latestByFlow.get(flowKey);
    if (latest === undefined) {
      latest =
        (latestQuery.get(candidate.workspaceId, candidate.flowName) as LiveFlowBuildSummaryRow | undefined) ?? null;
      latestByFlow.set(flowKey, latest);
    }
    if (!latest || latest.id !== candidate.buildId || latest.supersededAt != null) {
      continue;
    }

    const latestExecutionProjectId =
      typeof latest.executionProjectId === "string" ? latest.executionProjectId.trim() : "";
    let allowedProjectIds = candidate.allowedProjectIds;
    if (latestExecutionProjectId) {
      if (!candidate.allowedProjectIds.has(latestExecutionProjectId)) {
        continue;
      }
      if (checkBinding) {
        try {
          if (
            !checkBinding({
              workspaceId: candidate.workspaceId,
              flowName: candidate.flowName,
              executionProjectId: latestExecutionProjectId,
            }).ok
          ) {
            continue;
          }
        } catch {
          // Keep the frozen build restricted strictly to its sealed executionProjectId.
        }
      }
      allowedProjectIds = new Set([latestExecutionProjectId]);
    }

    surviving.push({
      ...candidate,
      allowedProjectIds: new Set(allowedProjectIds),
    });
  }

  return surviving;
}

function isEligibleConnectedAccountItem(item: VaultStoredItem, adapter: string): boolean {
  const tags = item.metadata.tags ?? [];
  const provider = item.metadata.provenance?.provider?.trim().toLowerCase();
  return (
    item.status === "active" &&
    item.metadata.kind === "oauth-bundle" &&
    isKnownConnectedAccountAdapter(provider) &&
    provider === adapter.trim().toLowerCase() &&
    !tags.includes(BROKERED_PENDING_TAG)
  );
}

function hasFlowAllowGrant(
  grants: readonly VaultGrant[],
  principalId: string,
  projectId: string,
  now: number,
): boolean {
  return grants.some(
    (grant) =>
      grant.principalType === "agent" &&
      grant.principalId === principalId &&
      grant.projectId === projectId &&
      grant.effect === "allow" &&
      (grant.expiresAt === undefined || grant.expiresAt > now) &&
      grant.actions.includes("discover") &&
      grant.actions.includes("use"),
  );
}

function hasActiveFlowDenyGrant(
  grants: readonly VaultGrant[],
  principalId: string,
  projectId: string,
  now: number,
): boolean {
  return grants.some(
    (grant) =>
      grant.principalType === "agent" &&
      grant.principalId === principalId &&
      (grant.projectId === undefined || grant.projectId === projectId) &&
      grant.effect === "deny" &&
      (grant.expiresAt === undefined || grant.expiresAt > now) &&
      (grant.actions.includes("discover") || grant.actions.includes("use")),
  );
}

function isVaultLockedFailure(error: unknown): boolean {
  return (
    error instanceof VaultLockedError ||
    (error instanceof Error && (error.name === "VaultLockedError" || /vault is locked/i.test(error.message)))
  );
}

function readPrepared(context: PlayerOneMigrationContext): Prepared | undefined {
  const value = context.prepared as Prepared | undefined;
  if (!value || (value.status !== "ready" && value.status !== "deferred")) {
    return undefined;
  }
  return value;
}

export function createBackfillFlowConnectionGrantsMigration(
  deps: BackfillFlowConnectionGrantsDeps = defaultDeps,
  id: string = BACKFILL_FLOW_CONNECTION_GRANTS_ID,
): PlayerOneMigration {
  const now = deps.now ?? (() => Date.now());

  return {
    id,
    introducedIn: "4.2.5",
    kind: "boot-once",
    prepare: async ({ log, deferredState }): Promise<Prepared> => {
      const orchDb = deps.orchestrationDb();
      const candidates =
        deferredState !== undefined
          ? filterStillLiveFrozenCandidates(
              orchDb,
              parseDeferredSnapshot(deferredState),
              deps.checkExecutionProjectBinding,
            )
          : collectLiveFlowConnectionCandidates(
              orchDb,
              deps.listFlowProjectIds,
              deps.checkExecutionProjectBinding,
              log,
            );
      if (candidates.length === 0) {
        return {
          status: "ready",
          vault: null,
          targets: [],
          alreadyGranted: 0,
          skippedDenied: 0,
          skippedIneligible: 0,
        };
      }

      const snapshotJson = deferredState ?? serializeDeferredSnapshot(candidates);

      let vault: VaultService;
      try {
        vault = await deps.getVaultService();
      } catch (error) {
        return {
          status: "deferred",
          reason: isVaultLockedFailure(error)
            ? "vault is locked"
            : `vault unavailable (${error instanceof Error ? error.message : String(error)})`,
          snapshotJson,
        };
      }

      const targets: BackfillGrantTarget[] = [];
      const seenTargets = new Set<string>();
      let alreadyGranted = 0;
      let skippedDenied = 0;
      let skippedIneligible = 0;
      const timestamp = now();

      for (const candidate of candidates) {
        let item: VaultStoredItem;
        try {
          item = await vault.getManagedItem(MIGRATION_MANAGEMENT_CONTEXT, candidate.itemId);
        } catch (error) {
          if (isVaultLockedFailure(error)) {
            return { status: "deferred", reason: "vault is locked", snapshotJson };
          }
          if (error instanceof VaultAccessDeniedError) {
            skippedIneligible += 1;
            continue;
          }
          throw error;
        }

        const itemProjectId = item.projectId?.trim();
        if (
          !itemProjectId ||
          !candidate.allowedProjectIds.has(itemProjectId) ||
          !isEligibleConnectedAccountItem(item, candidate.adapter)
        ) {
          skippedIneligible += 1;
          continue;
        }

        let grants: VaultGrant[];
        try {
          grants = await vault.listItemGrants(MIGRATION_MANAGEMENT_CONTEXT, item.id);
        } catch (error) {
          if (isVaultLockedFailure(error)) {
            return { status: "deferred", reason: "vault is locked", snapshotJson };
          }
          throw error;
        }
        if (hasActiveFlowDenyGrant(grants, candidate.principalId, itemProjectId, timestamp)) {
          skippedDenied += 1;
          continue;
        }
        if (hasFlowAllowGrant(grants, candidate.principalId, itemProjectId, timestamp)) {
          alreadyGranted += 1;
          continue;
        }

        const targetKey = `${item.id}\0${candidate.principalId}\0${itemProjectId}`;
        if (seenTargets.has(targetKey)) {
          continue;
        }
        seenTargets.add(targetKey);
        targets.push({
          item,
          principalId: candidate.principalId,
          projectId: itemProjectId,
        });
      }

      return {
        status: "ready",
        vault,
        targets,
        alreadyGranted,
        skippedDenied,
        skippedIneligible,
      };
    },

    deferral: (context) => {
      const prepared = readPrepared(context);
      return prepared?.status === "deferred" ? prepared.reason : undefined;
    },

    deferredState: (context) => {
      const prepared = readPrepared(context);
      return prepared?.status === "deferred" ? prepared.snapshotJson : undefined;
    },

    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        throw new Error(`${id}: migration was not prepared on this boot`);
      }
      if (prepared.status === "deferred") {
        throw new Error(`${id}: cannot run while deferred (${prepared.reason})`);
      }
      if (!prepared.vault || prepared.targets.length === 0) {
        return;
      }

      let granted = 0;
      for (const target of prepared.targets) {
        prepared.vault.grantPreparedItemSync(MIGRATION_MANAGEMENT_CONTEXT, target.item, {
          principalType: "agent",
          principalId: target.principalId,
          projectId: target.projectId,
          actions: ["discover", "use"],
        });
        granted += 1;
      }

      context.log.info(
        `${id}: granted=${granted} alreadyGranted=${prepared.alreadyGranted} skippedDenied=${prepared.skippedDenied} skippedIneligible=${prepared.skippedIneligible}`,
      );
    },

    verify: (context) => {
      const prepared = readPrepared(context);
      if (!prepared || prepared.status === "deferred") {
        return false;
      }
      if (prepared.targets.length === 0) {
        return true;
      }
      if (!prepared.vault) {
        return false;
      }
      const timestamp = now();
      for (const target of prepared.targets) {
        const grants = prepared.vault.listItemGrantsSync(MIGRATION_MANAGEMENT_CONTEXT, target.item.id);
        if (
          !hasFlowAllowGrant(grants, target.principalId, target.projectId, timestamp) &&
          !hasActiveFlowDenyGrant(grants, target.principalId, target.projectId, timestamp)
        ) {
          return false;
        }
      }
      return true;
    },
  };
}

export const migration: PlayerOneMigration = createBackfillFlowConnectionGrantsMigration();
