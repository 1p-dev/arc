// Split out of apply.ts (chunk 21). Bodies verbatim by line range.
//
// Flows and the providers they dispatch through, including the build
// artifacts a flow carries and the trigger state it is restored with.

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import type { FlowArtifactSpec } from "../flowdown/builds/artifact-spec.js";
import {
  assertFlowBuildArtifactIntegrity,
  flowBuildArtifactRoot,
  protectFlowBuildArtifactDirectory,
  removeFlowBuildArtifactDirectory,
} from "../flowdown/builds/artifacts.js";
import { listFlows } from "../flowdown/list.js";
import { getFlowProvider } from "../flowdown/store/provider-registry.js";
import {
  flowTriggerRequiresStagedActivation,
  isFlowScheduleDeclaration,
  setFlowTriggerState,
  type FlowTriggerRuntimeState,
  type FlowTriggerSubscription,
} from "../flowdown/store/trigger-registry.js";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { parseFlowWebhookPrincipalId } from "../vault/flow-webhook-principal.js";
import type { VaultActorRef, VaultAuthorizationContext } from "../vault/types.js";
import {
  restoreLegacyArtifactCommandExecutable,
  restorePortableArtifactExecutableFiles,
  validateImportedFlowArtifactSpec,
} from "./apply-artifacts.js";
import { upsertRow } from "./apply-entities.js";
import { assertUnder, mappedId, mergeDirWithUndo, outsideFolders, readJsonFromStaging } from "./apply-fs.js";
import type { EntityApplier } from "./apply-types.js";
import { resolveImportedAutomationOrigin } from "./import-origin.js";
import { flowArchiveSegment, splitFlowId, type PortableFlowTriggerState } from "./pack.js";
import { restoreRedacted } from "./redact.js";
import { heldItemName } from "./restore-hold.js";

// ---------------------------------------------------------------------------
// Flow applier: restore the source dir byte-exact (so sourceHash matches and
// triggers survive) and re-path the build row to the target host.
// ---------------------------------------------------------------------------

export function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** Collision proxy: a flow is "live" if it has any build row in this workspace. */
export function flowExistsLive(workspaceId: string, flowName: string): boolean {
  const db = getDb();
  const row = db
    .prepare(`SELECT 1 FROM flow_builds WHERE workspaceId = ? AND flowName = ? LIMIT 1`)
    .get(...sqlParams(workspaceId, flowName));
  return !!row;
}

export function parsePortableFlowTriggerStates(value: unknown): PortableFlowTriggerState[] | null {
  if (value === undefined) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw new Error("flow trigger state payload must be an array");
  }
  const seenIndexes = new Set<number>();
  return value.map((raw, rowIndex) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`flow trigger state row ${rowIndex} is invalid`);
    }
    const row = raw as Record<string, unknown>;
    const subscriptionIndex = row.subscriptionIndex;
    const triggerType = row.triggerType;
    const state = row.state;
    const fireCount = row.fireCount;
    const lastFiredAt = row.lastFiredAt;
    const registeredAt = row.registeredAt;
    if (!Number.isSafeInteger(subscriptionIndex) || (subscriptionIndex as number) < 0) {
      throw new Error(`flow trigger state row ${rowIndex} has an invalid subscriptionIndex`);
    }
    if (seenIndexes.has(subscriptionIndex as number)) {
      throw new Error(`flow trigger state row ${rowIndex} duplicates subscriptionIndex`);
    }
    seenIndexes.add(subscriptionIndex as number);
    if (typeof triggerType !== "string" || !triggerType) {
      throw new Error(`flow trigger state row ${rowIndex} has an invalid triggerType`);
    }
    if (!isFlowTriggerRuntimeState(state)) {
      throw new Error(`flow trigger state row ${rowIndex} has an invalid state`);
    }
    if (!Number.isSafeInteger(fireCount) || (fireCount as number) < 0) {
      throw new Error(`flow trigger state row ${rowIndex} has an invalid fireCount`);
    }
    if (lastFiredAt !== null && (!Number.isSafeInteger(lastFiredAt) || (lastFiredAt as number) < 0)) {
      throw new Error(`flow trigger state row ${rowIndex} has an invalid lastFiredAt`);
    }
    if (!Number.isSafeInteger(registeredAt) || (registeredAt as number) < 0) {
      throw new Error(`flow trigger state row ${rowIndex} has an invalid registeredAt`);
    }
    return {
      subscriptionIndex: subscriptionIndex as number,
      triggerType,
      state,
      fireCount: fireCount as number,
      lastFiredAt: lastFiredAt as number | null,
      registeredAt: registeredAt as number,
    };
  });
}

export function isFlowTriggerRuntimeState(value: unknown): value is FlowTriggerRuntimeState {
  return value === "active" || value === "draft" || value === "disabled" || value === "unregistered";
}

export async function restoreFlowTriggerStates(params: {
  payload: unknown;
  workspaceId: string;
  flowName: string;
  flowPath: string;
  /** Set for a full restore: triggers that would restore active are held disabled; returns their subscription ids. */
  hold?: boolean;
  /** Set for a merge: schedule triggers enter staged activation (`disabled`) rather than running immediately. */
  disableSchedules?: boolean;
}): Promise<string[]> {
  // The field is additive. Backups created before it existed have no
  // `triggerStates` snapshot; on a merge, declared schedule triggers still
  // arrive disabled so default registration does not start them immediately.
  const rows = parsePortableFlowTriggerStates(params.payload);
  if (rows === null) {
    if (params.disableSchedules === true) {
      const flow = (
        await listFlows({
          workspaceId: params.workspaceId,
          includeUnregisteredTriggers: true,
        })
      ).find((candidate) => candidate.name === params.flowName && resolve(candidate.path) === resolve(params.flowPath));
      if (flow) {
        for (const subscription of flow.triggers) {
          if (isFlowScheduleDeclaration(subscription)) {
            setFlowTriggerState({ subscription, state: "disabled" });
          }
        }
      }
    }
    return [];
  }

  const flow = (
    await listFlows({
      workspaceId: params.workspaceId,
      includeUnregisteredTriggers: true,
    })
  ).find((candidate) => candidate.name === params.flowName && resolve(candidate.path) === resolve(params.flowPath));
  if (!flow) {
    throw new Error(`restored flow trigger declarations not found: ${params.workspaceId}/${params.flowName}`);
  }
  if (rows.length !== flow.triggers.length) {
    throw new Error(`flow trigger state payload must cover every restored declaration for ${params.flowName}`);
  }

  const mapped: Array<{
    row: PortableFlowTriggerState;
    subscription: FlowTriggerSubscription;
  }> = rows.map((row) => {
    const subscription = flow.triggers[row.subscriptionIndex];
    if (!subscription || subscription.type !== row.triggerType) {
      throw new Error(`restored flow trigger ${row.subscriptionIndex} does not match ${params.flowName}`);
    }
    return { row, subscription };
  });

  const db = getDb();
  db.prepare(`DELETE FROM flow_trigger_state WHERE workspaceId = ? AND flowName = ?`).run(
    ...sqlParams(params.workspaceId, params.flowName),
  );
  const held: string[] = [];
  for (const { row, subscription } of mapped) {
    // Provider/account admission belongs to the target instance. A backup is
    // not activation evidence, so external ingress always restores disabled.
    // On a merge, schedule triggers use the same staged-activation path so
    // imported schedules do not duplicate live ones.
    const requiresStagedActivation =
      flowTriggerRequiresStagedActivation(subscription) ||
      (params.disableSchedules === true && isFlowScheduleDeclaration(subscription));
    const state = row.state === "active" && requiresStagedActivation ? "disabled" : row.state;
    // A full restore holds every trigger that would otherwise run, until Go live.
    const holdThis = params.hold === true && state === "active";
    if (holdThis) {
      held.push(subscription.id);
    }
    setFlowTriggerState({
      subscription: {
        ...subscription,
        fireCount: row.fireCount,
        lastFiredAt: row.lastFiredAt ?? undefined,
        registeredAt: row.registeredAt,
      },
      state: holdThis ? "disabled" : state,
    });
  }
  return held;
}

async function revokeOverwrittenFlowVaultAccess(workspaceId: string, flowName: string): Promise<void> {
  const exactFlowPrincipal = `flow:${workspaceId}:${flowName}`;
  const matchesWebhook = (principalId: string | undefined): boolean => {
    const parsed = parseFlowWebhookPrincipalId(principalId);
    return parsed !== null && parsed.workspaceId === workspaceId && parsed.flowName === flowName;
  };
  const operatorCtx: VaultAuthorizationContext = {
    principalType: "operator",
    principalId: "backup-import",
    consumer: "backup-import",
    purpose: "revoke overwritten flow Vault access",
    operator: true,
  };
  const actor: VaultActorRef = { principalType: "operator", principalId: "backup-import" };
  try {
    const vaultRuntime = await import("../vault/runtime.js");
    // Ensure the Vault runtime store is open without requiring decryption keys.
    if (typeof vaultRuntime.getVaultRuntimeStatus === "function") {
      await vaultRuntime.getVaultRuntimeStatus();
    }
    const openService =
      typeof vaultRuntime.getOpenVaultServiceForMasking === "function"
        ? vaultRuntime.getOpenVaultServiceForMasking()
        : undefined;
    if (openService) {
      try {
        const items = await openService.listItems(operatorCtx);
        for (const item of items) {
          const grants = await openService.listItemGrants(operatorCtx, item.id);
          for (const grant of grants) {
            if (
              (grant.principalType === "agent" && grant.principalId === exactFlowPrincipal) ||
              (grant.principalType === "integration" && matchesWebhook(grant.principalId))
            ) {
              await openService.revokeGrant(operatorCtx, grant.id);
            }
          }
          const bindings = await openService.listItemUseBindings(operatorCtx, item.id);
          for (const binding of bindings) {
            if (binding.revokedAt !== undefined) {
              continue;
            }
            if (
              (binding.principalType === "agent" && binding.principalId === exactFlowPrincipal) ||
              (binding.principalType === "integration" && matchesWebhook(binding.principalId)) ||
              binding.consumer === exactFlowPrincipal
            ) {
              await openService.revokeUseBinding(operatorCtx, binding.id);
            }
          }
        }
        const pending = await openService.listAccessRequests(operatorCtx, { status: "pending" });
        for (const request of pending) {
          if (
            (request.target.principalType === "agent" && request.target.principalId === exactFlowPrincipal) ||
            (request.target.principalType === "integration" && matchesWebhook(request.target.principalId))
          ) {
            await openService.decideAccessRequest(operatorCtx, request.id, {
              decision: "deny",
              reason: "Flow overwritten by backup import",
            });
          }
        }
        return;
      } catch {
        // Fall through to metadata store cleanup when the Vault is locked.
      }
    }

    const store =
      typeof vaultRuntime.getOpenVaultStoreForMaintenance === "function"
        ? vaultRuntime.getOpenVaultStoreForMaintenance()
        : undefined;
    if (!store) {
      return;
    }
    for (const binding of store.listUseBindings({ activeOnly: true })) {
      if (
        (binding.principalType === "agent" && binding.principalId === exactFlowPrincipal) ||
        (binding.principalType === "integration" && matchesWebhook(binding.principalId)) ||
        binding.consumer === exactFlowPrincipal
      ) {
        store.revokeUseBinding(binding.id);
      }
    }
    for (const request of store.listAccessRequests({ status: "pending" })) {
      if (
        (request.target.principalType === "agent" && request.target.principalId === exactFlowPrincipal) ||
        (request.target.principalType === "integration" && matchesWebhook(request.target.principalId))
      ) {
        store.decideAccessRequest({
          id: request.id,
          status: "cancelled",
          decidedBy: actor,
          decisionReason: "Flow overwritten by backup import",
        });
      }
    }
    for (const grant of store.listGrantsForPrincipal("agent", exactFlowPrincipal)) {
      store.removeGrant(grant.id, actor);
    }
    for (const grant of store.listGrantsForPrincipalType("integration")) {
      if (matchesWebhook(grant.principalId)) {
        store.removeGrant(grant.id, actor);
      }
    }
  } catch {
    // Best-effort cleanup when the Vault store is unavailable.
  }
}

export const flowApplier: EntityApplier = {
  type: "flow",
  exists(id) {
    const { workspaceId, flowName } = splitFlowId(id);
    return flowExistsLive(workspaceId, flowName);
  },
  async apply(entity, ctx) {
    const targetId = ctx.targetId ?? entity.id;
    const existed = this.exists(targetId);
    if (ctx.resolution === "skip" && existed) {
      return false;
    }
    const { workspaceId, flowName } = splitFlowId(targetId);
    const seg = flowArchiveSegment(entity.id);
    const meta = readJsonFromStaging<{
      flowPathRel: string;
      flowDirRel: string;
      triggerStates?: unknown;
    }>(ctx.stagingDir, `flows/${seg}/flow.json`);
    const ws = getDb()
      .prepare(`SELECT localPath FROM workspaces WHERE id = ?`)
      .get(...sqlParams(workspaceId)) as { localPath?: string } | undefined;
    if (!ws?.localPath) {
      throw new Error(`flow target workspace missing or has no localPath: ${workspaceId}`);
    }
    // flowDirRel / flowPathRel come from a (possibly hostile) manifest and are
    // used as fs destinations — assert they stay inside the workspace dir.
    const flowFile = posix.relative(meta.flowDirRel, meta.flowPathRel);
    const destFlowDir = ctx.folder ?? assertUnder(ws.localPath, meta.flowDirRel);
    const newFlowPath = ctx.folder ? assertUnder(ctx.folder, flowFile) : assertUnder(ws.localPath, meta.flowPathRel);
    const srcDir = join(ctx.stagingDir, "flows", seg, "source");
    mergeDirWithUndo(ctx, destFlowDir, srcDir, outsideFolders(ctx.leaves));

    // Restore the build row, re-pathed from the old host's flow dir to this one.
    const buildPath = join(ctx.stagingDir, "flows", seg, "build.json");
    if (existsSync(buildPath)) {
      const build = JSON.parse(readFileSync(buildPath, "utf-8")) as Record<string, unknown>;
      if (typeof build.id !== "string" || !build.id.trim()) {
        throw new Error("imported Flowdown build id is missing");
      }
      const existingBuildOwner = getDb()
        .prepare(`SELECT workspaceId, flowName FROM flow_builds WHERE id = ?`)
        .get(...sqlParams(build.id)) as
        | {
            workspaceId?: string;
            flowName?: string;
          }
        | undefined;
      if (
        existingBuildOwner &&
        (existingBuildOwner.workspaceId !== workspaceId || existingBuildOwner.flowName !== flowName)
      ) {
        // Build ids are globally unique. Reusing a portable source id for a
        // remapped target would make INSERT OR REPLACE delete the first flow's
        // accepted build row.
        build.id = `flow_build_${randomUUID()}`;
      }
      build.workspaceId = workspaceId;
      build.flowName = flowName;
      const sourceExecutionProjectId =
        typeof build.executionProjectId === "string" ? build.executionProjectId.trim() : "";
      build.executionProjectId = sourceExecutionProjectId
        ? (ctx.projectIdMap?.[sourceExecutionProjectId] ?? null)
        : null;
      const toPosix = (p: string) => p.split("\\").join("/");
      const oldFlowPath = typeof build.flowPath === "string" ? build.flowPath : "";
      // Normalise to posix for the prefix match so a Windows<->Linux restore
      // still re-paths absolute artifact references (dirname() is platform-bound).
      const oldFlowDirPosix = oldFlowPath ? toPosix(oldFlowPath).split("/").slice(0, -1).join("/") : "";
      const destFlowDirPosix = toPosix(destFlowDir);
      const artifactArchiveDir = join(ctx.stagingDir, "flows", seg, "artifact");
      const expectedArtifactAvailable = build.artifactAvailable == null || Number(build.artifactAvailable) !== 0;
      let restoredArtifactDir: string | null = null;
      if (expectedArtifactAvailable && existsSync(artifactArchiveDir)) {
        restoredArtifactDir = join(flowBuildArtifactRoot(), `flow_build_import_${randomUUID()}`);
        mergeDirWithUndo(ctx, restoredArtifactDir, artifactArchiveDir);
      } else if (expectedArtifactAvailable) {
        // Older/incomplete archives did not carry immutable build bytes. Keep
        // the source, but never claim that mutable files are an accepted build.
        build.artifactAvailable = 0;
        build.cleanedAt = new Date().toISOString();
      }
      build.flowPath = newFlowPath;
      if (typeof build.artifact !== "string") {
        if (restoredArtifactDir) {
          removeFlowBuildArtifactDirectory(restoredArtifactDir);
        }
        throw new Error("imported Flowdown build artifact metadata is missing");
      }

      let parsedArtifact: unknown;
      try {
        parsedArtifact = JSON.parse(build.artifact) as unknown;
      } catch (cause) {
        if (restoredArtifactDir) {
          removeFlowBuildArtifactDirectory(restoredArtifactDir);
        }
        throw new Error("imported Flowdown build artifact metadata is invalid JSON", { cause });
      }
      if (!parsedArtifact || typeof parsedArtifact !== "object" || Array.isArray(parsedArtifact)) {
        if (restoredArtifactDir) {
          removeFlowBuildArtifactDirectory(restoredArtifactDir);
        }
        throw new Error("imported Flowdown build artifact metadata must be an object");
      }
      const art = parsedArtifact as Record<string, unknown>;

      try {
        const executableFiles = validateImportedFlowArtifactSpec(art);
        const oldArtifactCwdPosix = typeof art.cwd === "string" ? toPosix(art.cwd) : "";
        const restoredArtifactDirPosix = restoredArtifactDir ? toPosix(restoredArtifactDir) : "";
        const rePath = (s: unknown): unknown => {
          if (typeof s !== "string") {
            return s;
          }
          const sp = toPosix(s);
          if (
            oldArtifactCwdPosix &&
            restoredArtifactDirPosix &&
            (sp === oldArtifactCwdPosix || sp.startsWith(`${oldArtifactCwdPosix}/`))
          ) {
            return restoredArtifactDirPosix + sp.slice(oldArtifactCwdPosix.length);
          }
          return oldFlowDirPosix && (sp === oldFlowDirPosix || sp.startsWith(`${oldFlowDirPosix}/`))
            ? destFlowDirPosix + sp.slice(oldFlowDirPosix.length)
            : s;
        };
        art.cwd = restoredArtifactDir ?? destFlowDir;
        if (typeof art.command === "string") {
          art.command = rePath(art.command);
        }
        if (Array.isArray(art.args)) {
          art.args = art.args.map(rePath);
        }
        if (typeof art.acceptanceConfigPath === "string") {
          art.acceptanceConfigPath = rePath(art.acceptanceConfigPath);
        }
        if (restoredArtifactDir) {
          if (typeof art.integrityHash !== "string" || !art.integrityHash.trim()) {
            // Archives made before immutable content seals cannot prove that
            // their executable bytes are the accepted bytes.
            removeFlowBuildArtifactDirectory(restoredArtifactDir);
            restoredArtifactDir = null;
            art.cwd = destFlowDir;
            build.artifactAvailable = 0;
            build.cleanedAt = new Date().toISOString();
          } else {
            if (executableFiles) {
              art.executableFiles = executableFiles;
              restorePortableArtifactExecutableFiles(restoredArtifactDir, executableFiles);
              protectFlowBuildArtifactDirectory(restoredArtifactDir, executableFiles);
            } else {
              restoreLegacyArtifactCommandExecutable(restoredArtifactDir, art);
              protectFlowBuildArtifactDirectory(restoredArtifactDir);
            }
            assertFlowBuildArtifactIntegrity(art as unknown as FlowArtifactSpec);
            build.artifactAvailable = 1;
            build.cleanedAt = null;
          }
        }
        // Restore the live build's artifact.env when the no-secrets export
        // deleted it, so an overwrite import never wipes live runtime env.
        if (!ctx.includeSecrets && art.env === undefined && typeof build.id === "string") {
          const live = getDb()
            .prepare(`SELECT artifact FROM flow_builds WHERE id = ?`)
            .get(...sqlParams(build.id)) as { artifact?: string } | undefined;
          if (live?.artifact) {
            try {
              const liveArt = JSON.parse(live.artifact) as Record<string, unknown>;
              if (liveArt.env !== undefined) {
                art.env = liveArt.env;
              }
            } catch {
              // leave env absent
            }
          }
        }
        build.artifact = JSON.stringify(art);
      } catch (cause) {
        if (restoredArtifactDir) {
          removeFlowBuildArtifactDirectory(restoredArtifactDir);
        }
        throw cause;
      }
      if (build.status === "built") {
        const row = getDb()
          .prepare(
            `SELECT MAX(acceptedRevision) AS revision
               FROM flow_builds
              WHERE workspaceId = ? AND flowName = ? AND status = 'built'`,
          )
          .get(...sqlParams(workspaceId, flowName)) as { revision?: number | null } | undefined;
        const previous = row?.revision ?? 0;
        if (!Number.isSafeInteger(previous) || previous < 0 || previous >= Number.MAX_SAFE_INTEGER) {
          throw new Error("Cannot allocate the imported flow build revision.");
        }
        // Revision is target-local authority. A portable source revision is
        // evidence only and must never decide which target build is current.
        build.acceptedRevision = previous + 1;
      }
      build.makerOrigin = resolveImportedAutomationOrigin(build.makerOrigin, ctx.approvingTurn) ?? null;
      upsertRow("flow_builds", build);
    }
    const isWholeInstanceRestore =
      ctx.hold !== undefined ||
      (ctx.applying !== undefined && [...ctx.applying].some((key) => key.startsWith("instance:")));
    if (existed && !isWholeInstanceRestore) {
      await revokeOverwrittenFlowVaultAccess(workspaceId, flowName);
    }
    const heldTriggers = await restoreFlowTriggerStates({
      payload: meta.triggerStates,
      workspaceId,
      flowName,
      flowPath: newFlowPath,
      hold: ctx.hold !== undefined,
      disableSchedules: ctx.hold === undefined,
    });
    if (ctx.hold && heldTriggers.length > 0) {
      const name = heldItemName(flowName, targetId);
      ctx.hold.add({
        kind: "flowTrigger",
        flowId: targetId,
        ...(name ? { name } : {}),
        subscriptionIds: heldTriggers,
      });
    }
    return true;
  },
};

// ---------------------------------------------------------------------------
// Flow-provider applier: upsert the row, but force it back to a non-running
// "draft" state so the operator re-approves on the target (providers execute
// code and carry their own approval lifecycle).
// ---------------------------------------------------------------------------

export const flowProviderApplier: EntityApplier = {
  type: "flowProvider",
  exists(id) {
    return getFlowProvider(id) != null;
  },
  async apply(entity, ctx) {
    const targetId = ctx.targetId ?? entity.id;
    if (ctx.resolution === "skip" && this.exists(targetId)) {
      return false;
    }
    const rawRow = readJsonFromStaging<Record<string, unknown>>(ctx.stagingDir, `flowProviders/${entity.id}.json`);
    const row: Record<string, unknown> = {
      ...rawRow,
      id: targetId,
      workspaceId: mappedId(ctx, "workspace", rawRow.workspaceId),
    };
    if (!ctx.includeSecrets) {
      const existing = getDb()
        .prepare(`SELECT * FROM flow_providers WHERE id = ?`)
        .get(...sqlParams(targetId)) as Record<string, unknown> | undefined;
      for (const col of ["manifestJson", "artifactJson"]) {
        if (typeof row[col] !== "string") {
          continue;
        }
        const incoming = safeParse(row[col]);
        const live = existing && typeof existing[col] === "string" ? safeParse(existing[col]) : null;
        row[col] = JSON.stringify(restoreRedacted(incoming, live));
      }
    }
    // Always import in a non-running state pending operator re-approval.
    row.state = "draft";
    row.approvedAt = null;
    row.approvedBy = null;
    row.lastError = null;
    upsertRow("flow_providers", row);
    return true;
  },
};
