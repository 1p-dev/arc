import fs from "node:fs";
import path from "node:path";
import { resolveSessionFilePath } from "../config/sessions.js";
import { dbReadUpdatedAt } from "../config/sessions/sessions-db.js";
import { loadSessionEntry } from "../gateway/session-utils.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { keptInOrderHere } from "../memory-providers/sleep.js";
import {
  MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
  MemorySpacePermanentFaultError,
  getMemorySpaceProvider,
  type MemorySpaceDescriptor,
  type MemorySpacePendingInputs,
  type MemorySpaceProvider,
  type MemorySpaceSnapshot,
} from "../memory-spaces/provider.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { readEngramCleanupPrompt } from "./base-prompt.js";
import { ENGRAM_HELD_BACK_DIR } from "./mutation-policy.js";
import {
  ENGRAM_HEALTH_STEER_ATTEMPTS,
  ENGRAM_HEALTH_STEER_DELAY_MS,
  ENGRAM_PERIODIC_CLEANUP_PENDING_KEY,
} from "./policy.js";
import {
  buildEngramSessionContextEntry,
  loadEngramOwnerRole,
  type EngramOwnerRole,
  type EngramOwnerRoleLoader,
} from "./run-context.js";
import {
  describeEngramSleepPoolsDiffer,
  engramSleepPoolsUnreadableError,
  resolveEngramSpaceRoutingProject,
  type EngramSleepRoutingProject,
  type EngramSleepSpace,
} from "./sleep-routing-project.js";
import { assertEngramTargetBinding, targetBindingFromMemorySpaceSnapshot } from "./target-binding.js";
import {
  ENGRAM_DEFAULT_THRESHOLD_FILES,
  ENGRAM_DEFAULT_THRESHOLD_MINUTES,
  type EngramLegacyMemorySpace,
  type EngramPendingWork,
  type EngramRuntimeAdapter,
} from "./types.js";

const ENGRAM_LANE = "engram";
const log = createSubsystemLogger("engram");

type EngramRuntimeTransport = {
  subagent: Pick<PluginRuntime["subagent"], "run" | "waitForRun">;
  sessionInput: PluginRuntime["sessionInput"];
};

function isSafeDirectChildName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !/[\\/`\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)
  );
}

function assertMemorySpaceSnapshotContract(snapshot: MemorySpaceSnapshot): void {
  const pending = snapshot.pending as unknown as { inboxEntries?: unknown };
  const entries = pending?.inboxEntries;
  const contracts = snapshot.contracts as unknown as Record<string, unknown> | undefined;
  const validEntries =
    Array.isArray(entries) &&
    entries.every(
      (entry) =>
        !!entry &&
        typeof entry === "object" &&
        isSafeDirectChildName((entry as { name?: unknown }).name) &&
        Number.isSafeInteger((entry as { sizeBytes?: unknown }).sizeBytes) &&
        (entry as { sizeBytes: number }).sizeBytes >= 0,
    );
  const validContracts =
    !!contracts &&
    typeof contracts.readme === "string" &&
    (contracts.summary === null || typeof contracts.summary === "string") &&
    (contracts.recall === undefined || contracts.recall === null || typeof contracts.recall === "string") &&
    typeof contracts.read === "string" &&
    typeof contracts.write === "string" &&
    (contracts.notes === null || typeof contracts.notes === "string");
  if (!validEntries || !validContracts) {
    throw new Error("engram_memory_space_provider_contract_incompatible");
  }
}

function toLegacyMemorySpace(space: MemorySpaceDescriptor): EngramLegacyMemorySpace {
  const legacy = space.legacySleep;
  return {
    slug: space.slug,
    memoryId: space.id,
    ...(typeof space.bindingVersion === "number" ? { bindingVersion: space.bindingVersion } : {}),
    title: space.title,
    sleepEnabled: legacy?.enabled ?? true,
    thresholdFiles: legacy?.thresholdFiles ?? ENGRAM_DEFAULT_THRESHOLD_FILES,
    thresholdMinutes: legacy?.thresholdMinutes ?? ENGRAM_DEFAULT_THRESHOLD_MINUTES,
    createdAt: space.createdAt,
    lastSleepAt: legacy?.lastCompletedAt ?? null,
    lastStartedAt: legacy?.lastStartedAt ?? null,
    faultAt: legacy?.faultAt ?? null,
    faultReason: legacy?.faultReason ?? null,
  };
}

function toPendingWork(pending: MemorySpacePendingInputs): EngramPendingWork {
  return {
    hasWork: pending.hasWork,
    inboxFiles: pending.inboxFiles,
    pendingKeys: [...pending.pendingKeys],
    hasZoneWork: pending.organizeOnce.length > 0,
    ...(pending.cleanupHasContent !== undefined ? { cleanupHasContent: pending.cleanupHasContent } : {}),
    inboxEntries: pending.inboxEntries.map((entry) => ({
      name: entry.name,
      sizeBytes: entry.sizeBytes,
    })),
  };
}

/**
 * The Space's snapshot; given the keys a run was admitted for, its pending work
 * reports each of them still pending, however many entries the Space holds.
 */
async function requireSnapshot(
  provider: MemorySpaceProvider,
  slug: string,
  admittedPendingKeys?: readonly string[],
): Promise<MemorySpaceSnapshot> {
  const snapshot = await (admittedPendingKeys
    ? provider.getSnapshot({ slug }, { admittedPendingKeys })
    : provider.getSnapshot({ slug }));
  if (!snapshot) {
    throw new Error(`memory_space_not_found:${slug}`);
  }
  assertMemorySpaceSnapshotContract(snapshot);
  return snapshot;
}

function buildCompletionNudgeMessage(): string {
  return [
    "Your turn ended without calling `memory_system_sleep_complete`.",
    "",
    "Call `memory_system_sleep_complete` now to verify and finish this sleep pass:",
    "- If you finished or made partial progress on the admitted work, pass `summary` (and `cleanup_completed` if cleanup instructions were injected, plus `held_back` for any note set aside in `held-back/`).",
    "- If work is blocked, pass `summary` and a complete structured `failure`.",
    "A plain-text summary does not finish the run.",
  ].join("\n");
}

function heldBackCandidateName(fileName: string, attempt: number): string {
  if (attempt <= 1) {
    return fileName;
  }
  const ext = path.posix.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  return `${stem}-${attempt}${ext}`;
}

function buildHealthCheckMessage(message: string): string {
  return [
    message.trim() || "Periodic health check for the active Engram run.",
    "",
    "Acknowledge this check through a tool:",
    "- If work can continue safely, call `memory_system_sleep_checkpoint` with an optional concise progress note, then continue the run.",
    "- If work is blocked, call `memory_system_sleep_complete` with a complete structured `failure`, then stop.",
    "A plain-text reply does not acknowledge this health check.",
    "",
    // This check now joins a run that is still in progress (old tracker #627),
    // so it can land between two of your own tool calls. On 2026-07-23 a model
    // read an out-of-band health signal as a fault and submitted a completion
    // failure, which cancelled an innocent sibling run. Say plainly that this
    // is neither an error nor a new instruction.
    "This check arrived while your run is still in progress. It is not an error, not a fault report and not a new instruction. Acknowledge it, then carry straight on with the work you were already doing -- do not restart it, do not treat it as a reason to stop, and do not report a failure unless something is genuinely blocking you.",
  ].join("\n");
}

function admittedSnapshot(snapshot: MemorySpaceSnapshot, admittedKeys: readonly string[]): MemorySpaceSnapshot {
  const admitted = new Set(admittedKeys);
  const providerPending = new Set(snapshot.pending.pendingKeys);
  const inboxEntries = snapshot.pending.inboxEntries
    .filter((entry) => admitted.has(`inbox:${entry.name}`))
    .map((entry) => ({ ...entry }));
  const organizeOnce = snapshot.pending.organizeOnce.flatMap((zone) => {
    const newFiles = zone.newFiles.filter((name) => admitted.has(`zone:${zone.zone}:${name}`));
    return newFiles.length > 0 ? [{ ...zone, newFiles }] : [];
  });
  const pendingKeys = admittedKeys.filter(
    (key) =>
      key === MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY ||
      key === ENGRAM_PERIODIC_CLEANUP_PENDING_KEY ||
      providerPending.has(key),
  );
  return {
    ...snapshot,
    pending: {
      ...snapshot.pending,
      hasWork: pendingKeys.length > 0,
      inboxFiles: inboxEntries.length,
      inboxEntries,
      organizeOnce,
      pendingKeys,
    },
  };
}

function assertAllAdmittedPendingStillExist(snapshot: MemorySpaceSnapshot, admittedKeys: readonly string[]): void {
  const current = new Set(snapshot.pending.pendingKeys);
  const missing = admittedKeys.filter(
    (key) =>
      key !== MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY &&
      key !== ENGRAM_PERIODIC_CLEANUP_PENDING_KEY &&
      !current.has(key),
  );
  if (missing.length > 0) {
    throw new Error(`memory_space_pending_changed_before_launch:${snapshot.slug}:${missing.join(",")}`);
  }
}

/**
 * The later of two timestamps that mean "this session did something": the
 * transcript file's mtime and the store's `updated_at`.
 *
 * Only the first moves on every write. The store's `updated_at` is stamped by
 * turn PREPARATION (`persist-session-entry`), run start and run end -- not by
 * the transcript appends a working run makes between them. Read alone it froze
 * at 09:31:48Z for a whole 28-minute run on mai (old tracker #627): the last
 * thing that had prepared a turn was the health check's own queued fallback,
 * and every extension after that saw `idleSeconds` climb by 300. The mtime is
 * the signal; the store is kept as a floor for a transcript that cannot be
 * read.
 */
export function latestSessionActivityAt(params: {
  transcriptMtimeMs?: number | null;
  updatedAt?: number | null;
}): number | null {
  const candidates = [params.transcriptMtimeMs, params.updatedAt].filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0,
  );
  return candidates.length > 0 ? Math.max(...candidates) : null;
}

type SessionActivityDeps = {
  loadSessionEntry: typeof loadSessionEntry;
  dbReadUpdatedAt: typeof dbReadUpdatedAt;
  resolveSessionFilePath: typeof resolveSessionFilePath;
  statMtimeMs: (file: string) => number;
};

const defaultSessionActivityDeps: SessionActivityDeps = {
  loadSessionEntry,
  dbReadUpdatedAt,
  resolveSessionFilePath,
  statMtimeMs: (file) => fs.statSync(file).mtimeMs,
};

/** Production reader; the deps seam exists so a test can append to a real file. */
export function readSessionActivityFromStore(
  sessionKey: string,
  deps: SessionActivityDeps = defaultSessionActivityDeps,
): number | null {
  const loaded = deps.loadSessionEntry(sessionKey);
  const sessionId = loaded.entry?.sessionId;
  let transcriptMtimeMs: number | null = null;
  if (sessionId && loaded.storePath) {
    try {
      const transcriptPath = deps.resolveSessionFilePath(
        sessionId,
        loaded.entry?.sessionFile ? { sessionFile: loaded.entry.sessionFile } : undefined,
        { sessionsDir: path.dirname(loaded.storePath) },
      );
      transcriptMtimeMs = deps.statMtimeMs(transcriptPath);
    } catch {
      // An unreadable transcript proves nothing either way; fall back to the store.
    }
  }
  return latestSessionActivityAt({
    transcriptMtimeMs,
    updatedAt: loaded.storePath ? (deps.dbReadUpdatedAt(loaded.storePath, loaded.canonicalKey) ?? null) : null,
  });
}

export function createGatewayEngramRuntimeAdapter(params: {
  runtime: EngramRuntimeTransport;
  getProvider?: () => MemorySpaceProvider;
  loadOwnerRole?: EngramOwnerRoleLoader;
  loadCleanupPrompt?: () => string;
  now?: () => number;
  /** Test seam. Production reads the session store. */
  readSessionActivity?: (sessionKey: string) => number | null | Promise<number | null>;
  /** Test seam. Production reads the space's projects and their pools. */
  resolveSleepRoutingProject?: (space: EngramSleepSpace) => EngramSleepRoutingProject;
}): EngramRuntimeAdapter {
  const provider = params.getProvider ?? getMemorySpaceProvider;
  const readSessionActivity = params.readSessionActivity ?? readSessionActivityFromStore;
  const ownerRole = params.loadOwnerRole ?? loadEngramOwnerRole;
  const cleanupPrompt = params.loadCleanupPrompt ?? readEngramCleanupPrompt;
  const now = params.now ?? Date.now;
  const sleepRoutingProject = params.resolveSleepRoutingProject ?? ((space) => resolveEngramSpaceRoutingProject(space));
  return {
    async listMemorySpaces() {
      // Only the spaces this instance keeps in order: a space whose provider
      // sleeps it itself (Fold) is never slept by Engram too.
      return (await provider().listSpaces()).filter(keptInOrderHere).map(toLegacyMemorySpace);
    },

    async maintainBaseline(slug, expectedIdentity) {
      const memorySpaces = provider();
      return memorySpaces.maintainBaseline
        ? await memorySpaces.maintainBaseline({
            selector: { slug },
            ...(expectedIdentity ? { expectedIdentity } : {}),
          })
        : null;
    },

    async resolveTargetBinding(slug) {
      return targetBindingFromMemorySpaceSnapshot(await requireSnapshot(provider(), slug));
    },

    async inspectPending(slug, targetBinding, options) {
      if (!targetBinding) {
        return toPendingWork(await provider().inspectPending({ slug }, options));
      }
      const snapshot = await requireSnapshot(provider(), slug, options?.admittedPendingKeys);
      assertEngramTargetBinding(snapshot, targetBinding);
      return toPendingWork(snapshot.pending);
    },

    async launch(request) {
      const memorySpaces = provider();
      const snapshot = await requireSnapshot(memorySpaces, request.slug, request.pending.pendingKeys);
      assertEngramTargetBinding(snapshot, request.targetBinding);
      const initialCleanupAdmitted = request.pending.pendingKeys.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY);
      if (!snapshot.pending.hasWork && !initialCleanupAdmitted) {
        throw new Error(`memory_space_has_no_pending_work:${request.slug}`);
      }
      const binding = targetBindingFromMemorySpaceSnapshot(snapshot);
      assertAllAdmittedPendingStillExist(snapshot, request.pending.pendingKeys);

      const launchSnapshot = await requireSnapshot(memorySpaces, request.slug, request.pending.pendingKeys);
      assertEngramTargetBinding(launchSnapshot, request.targetBinding);
      assertAllAdmittedPendingStillExist(launchSnapshot, request.pending.pendingKeys);
      const admittedLaunchSnapshot = admittedSnapshot(launchSnapshot, request.pending.pendingKeys);
      if (!admittedLaunchSnapshot.pending.hasWork) {
        throw new Error(`memory_space_has_no_admitted_pending_work:${request.slug}`);
      }
      let role: EngramOwnerRole | null = null;
      if (admittedLaunchSnapshot.kind === "agent") {
        const ownerAgentId = admittedLaunchSnapshot.ownerAgentId;
        if (!ownerAgentId) {
          throw new Error(`engram_owner_agent_missing:${request.slug}`);
        }
        role = await ownerRole(ownerAgentId);
      }
      const cleanupDue = admittedLaunchSnapshot.pending.pendingKeys.some(
        (key) => key === MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY || key === ENGRAM_PERIODIC_CLEANUP_PENDING_KEY,
      );
      // A cleanup-admitted run must never clear ordinary pending work without
      // the immutable maintenance instructions that justify the admission.
      const cleanupInstructions = cleanupDue ? cleanupPrompt() : null;
      const contextEntry = buildEngramSessionContextEntry({
        snapshot: admittedLaunchSnapshot,
        binding,
        ownerRole: role,
        cleanupInstructions,
        ...(request.pending.totalPendingInboxFiles !== undefined
          ? { totalPendingInboxFiles: request.pending.totalPendingInboxFiles }
          : {}),
        idempotencyKey: `engram:context:${request.sessionKey}`,
        requestTimestampMs: now(),
      });
      // The sleep is paid from its space's project pool. Where that pool is
      // ambiguous the run is refused, never paid from Default: Sleep goes off
      // for this space with a notice saying how to fix it, and the inbox waits.
      const routing = sleepRoutingProject({
        slug: admittedLaunchSnapshot.slug,
        kind: admittedLaunchSnapshot.kind,
        ownerAgentId: admittedLaunchSnapshot.ownerAgentId,
        projects: admittedLaunchSnapshot.projectAssociations,
      });
      if (routing.kind === "pools_differ") {
        const refusal = describeEngramSleepPoolsDiffer(routing);
        log.warn(refusal.logLine);
        throw new MemorySpacePermanentFaultError({
          category: "routing",
          code: "project_pools_differ",
          reason: refusal.reason,
          remediation: refusal.remediation,
        });
      }
      if (routing.kind === "pools_unreadable") {
        log.warn(`evt=engram-sleep-refused-pools-unreadable slug=${routing.slug}`);
        throw engramSleepPoolsUnreadableError(routing);
      }
      const { runId } = await params.runtime.subagent.run({
        lane: ENGRAM_LANE,
        sessionKey: request.sessionKey,
        // The RPC schema requires a non-empty message. inputSystemEntry is the
        // sole persisted/model-visible turn and never prompts with this value.
        message: "Process the inbox.",
        deliver: false,
        idempotencyKey: `engram:${request.sessionKey}`,
        engramAdmission: request.admission,
        inputSystemEntry: contextEntry,
      });
      return { agentRunId: runId };
    },

    async nudgeCompletion(request) {
      const { runId } = await params.runtime.subagent.run({
        lane: ENGRAM_LANE,
        sessionKey: request.sessionKey,
        message: "Call memory_system_sleep_complete now.",
        deliver: false,
        idempotencyKey: request.idempotencyKey,
        engramAdmission: request.admission,
        inputSystemEntry: {
          type: "system-notice",
          text: buildCompletionNudgeMessage(),
          severity: "info",
          idempotencyKey: request.idempotencyKey,
          data: { kind: "engram-completion-nudge" },
        },
      });
      return { agentRunId: runId };
    },

    async setAsideInboxItem(request) {
      const rawName: unknown = request.inboxFileName;
      if (!isSafeDirectChildName(rawName)) {
        throw new Error("engram_held_back_name_invalid");
      }
      if (request.targetBinding.indexedRoot === "." || request.targetBinding.indexedRoot === ENGRAM_HELD_BACK_DIR) {
        throw new Error("engram_held_back_requires_unindexed_root");
      }
      const memorySpaces = provider();
      const snapshot = await requireSnapshot(memorySpaces, request.slug, [`inbox:${rawName}`]);
      assertEngramTargetBinding(snapshot, request.targetBinding);
      const sourcePath = `${snapshot.pending.inboxPath}/${rawName}`;
      for (let attempt = 1; attempt <= 20; attempt += 1) {
        const candidateName = heldBackCandidateName(rawName, attempt);
        const destinationPath = `${ENGRAM_HELD_BACK_DIR}/${candidateName}`;
        try {
          await memorySpaces.files.move({
            selector: { id: snapshot.id },
            path: sourcePath,
            destinationPath,
          });
          return { name: candidateName, path: destinationPath };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes("workspace_file_exists") && attempt < 20) {
            continue;
          }
          throw error;
        }
      }
      throw new Error(`engram_held_back_destination_exhausted:${rawName}`);
    },

    async existingHeldBackPaths(slug, paths) {
      if (paths.length === 0) {
        return [];
      }
      const memorySpaces = provider();
      try {
        const listed = await memorySpaces.files.list({
          selector: { slug },
          path: ENGRAM_HELD_BACK_DIR,
        });
        const present = new Set(
          listed.entries
            .filter((entry) => entry.kind === "file")
            .map((entry) => `${ENGRAM_HELD_BACK_DIR}/${entry.name}`),
        );
        return paths.filter((candidate) => present.has(candidate));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("ENOENT") || message.includes("not_found") || message.includes("missing")) {
          return [];
        }
        // Fail conservative: keep recorded notes if the directory could not be read.
        return [...paths];
      }
    },

    async injectHealthCheck(request) {
      const receipt = await params.runtime.sessionInput.deliver({
        sessionKey: request.sessionKey,
        idempotencyKey: request.idempotencyKey,
        // The health turn has to reach a run that is still working, so it goes
        // in as an interrupt and keeps trying until a steering window opens.
        // `consumeOnClaim` is deliberately absent: it forbids interrupt mode,
        // and the stable idempotency key already makes a repeat delivery a
        // no-op (old tracker #627).
        steerMode: "interrupt",
        steerRetry: {
          attempts: ENGRAM_HEALTH_STEER_ATTEMPTS,
          delayMs: ENGRAM_HEALTH_STEER_DELAY_MS,
        },
        input: {
          kind: "system",
          type: "system-notice",
          text: buildHealthCheckMessage(request.message),
          severity: "info",
          rollupKey: "engram-health-check",
          modelContextLimit: 1,
          data: { kind: "engram-health-check" },
          suppressAssistantDisplay: true,
        },
        engramAdmission: request.admission,
      });
      if (receipt.status === "dropped") {
        throw new Error(`engram_health_check_delivery_dropped:${request.sessionKey}`);
      }
      return { inputId: receipt.deliveryId };
    },

    async sessionActivityAt(sessionKey) {
      return await readSessionActivity(sessionKey);
    },

    async waitForRun(agentRunId, timeoutMs) {
      return await params.runtime.subagent.waitForRun({ runId: agentRunId, timeoutMs });
    },
  };
}
