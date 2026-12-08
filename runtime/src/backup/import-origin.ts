// Origin stamping and merge switch-off rules for backup imports
// (T-1207 agent-backup-move step 1b, part 5).
//
// Every automation created by an import takes its owner origin from the
// approving turn via `flowBuildMakerOriginOfTurn` (`turnIsInside`), never from
// a hardcoded literal and never from an archive's own claim of operator.
// Outside origins recorded in the backup are kept (never widened).

import { connectionCarriesOwnerAuthority } from "../agents/session-owner-authority.js";
import { appSenderFields } from "../apps/permissions/sender.js";
import { flowBuildMakerOriginOfTurn } from "../flowdown/builds/maker-origin.js";
import { parseFlow } from "../flowdown/lib/parser.js";
import { inferTriggerType } from "../flowdown/lib/triggerInference.js";
import { isFlowScheduleDeclaration } from "../flowdown/store/trigger-registry.js";
import { normalizeInputProvenance, type InputProvenance } from "../sessions/input-provenance.js";
import {
  isMessageOrigin,
  moreOutsideOrigin,
  resolveEntryOrigin,
  turnIsInside,
  type MessageOrigin,
  type TurnOrigin,
} from "../sessions/message-origin.js";
import { readMidTurnInputProvenance } from "../sessions/transcript-records.js";
import type { TranscriptEntry } from "../ui-cards/rebuild.js";
import type { CardRecord } from "../ui-cards/types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";

/**
 * Pure. The operator origin carried by a positively inside approving turn
 * (`flowBuildMakerOriginOfTurn` + `turnIsInside`, refusing `sessionRefused`),
 * or undefined when the turn is outside, unreadable, door-default, unverified,
 * or absent.
 */
export function importApprovingOrigin(turn: TurnOrigin | undefined): MessageOrigin | undefined {
  if (!turn || turn.sessionRefused === true || !turnIsInside(turn)) {
    return undefined;
  }
  return flowBuildMakerOriginOfTurn(turn) ?? undefined;
}

/**
 * Pure. Whether a stored origin value from a backup is a valid outside origin
 * that must be kept rather than widened.
 */
export function isOutsideArchiveOrigin(value: unknown): value is MessageOrigin {
  return isMessageOrigin(value) && !turnIsInside({ origin: value, passedOn: false });
}

/**
 * Pure. Resolve the origin to write on an imported automation (scheduled task,
 * flow build, or job):
 * - A recorded outside origin in the backup (`contact`, `direct`, `group`,
 *   `phone`, `hook`, `cron`, `api`, `remote`) is always kept (never widened).
 * - Otherwise (absent, null, invalid, or archive-claimed `operator`, which is
 *   never trusted on its own), derive solely from the approving turn via
 *   `flowBuildMakerOriginOfTurn`.
 */
export function resolveImportedAutomationOrigin(
  archiveOrigin: unknown,
  approvingTurn: TurnOrigin | undefined,
): MessageOrigin | undefined {
  if (isOutsideArchiveOrigin(archiveOrigin)) {
    return archiveOrigin;
  }
  return importApprovingOrigin(approvingTurn);
}

/**
 * Pure. Whether a cron job's recorded `createdBy` names an external or plugin
 * channel (`provider !== "webchat"`). Those tasks stay unstamped on import so
 * their run resolves owner-list vs contact once channel plugins are loaded.
 */
export function hasExternalChannelCronCreator(createdBy: unknown): boolean {
  if (!createdBy || typeof createdBy !== "object" || Array.isArray(createdBy)) {
    return false;
  }
  const record = createdBy as { provider?: unknown; senderId?: unknown };
  const provider = typeof record.provider === "string" ? record.provider.trim().toLowerCase() : "";
  const senderId = typeof record.senderId === "string" ? record.senderId.trim() : "";
  if (!provider || !senderId) {
    return false;
  }
  return provider !== INTERNAL_MESSAGE_CHANNEL;
}

/** Extract the persisted `InputProvenance` from an answering transcript entry. */
function provenanceOfTranscriptEntry(entry: TranscriptEntry): InputProvenance | undefined {
  if (entry.type === "message") {
    const message = entry.message;
    if (!message || typeof message !== "object" || Array.isArray(message) || message.role !== "user") {
      return undefined;
    }
    return normalizeInputProvenance((message as { provenance?: unknown }).provenance);
  }
  if (entry.type === "custom_message") {
    return readMidTurnInputProvenance(entry);
  }
  return undefined;
}

/**
 * Resolve the approving `TurnOrigin` for an `import_apply` call backed by a
 * verified confirm card: BOTH the transcript entry that answered the card
 * (`card.answeredEntryId`, persisted with `kind: "external_user"` and an
 * origin) AND the run calling `import_apply` must be positively inside.
 * Fails closed (`undefined`) if the answer entry is missing, unreadable,
 * non-`external_user`, or outside.
 */
export function resolveCardApprovingTurn(params: {
  card: CardRecord | null;
  transcriptPath: string | null;
  callingRun: TurnOrigin | undefined;
  readEntries: (transcriptPath: string) => TranscriptEntry[] | null;
}): TurnOrigin | undefined {
  const { card, transcriptPath, callingRun } = params;
  if (!card?.answeredEntryId || !transcriptPath) {
    return undefined;
  }
  if (!callingRun || callingRun.sessionRefused === true || !turnIsInside(callingRun)) {
    return undefined;
  }
  const entries = params.readEntries(transcriptPath);
  if (!entries) {
    return undefined;
  }
  const answeringEntry = entries.find((entry) => entry.id === card.answeredEntryId);
  if (!answeringEntry) {
    return undefined;
  }
  const provenance = provenanceOfTranscriptEntry(answeringEntry);
  if (!provenance || provenance.kind !== "external_user" || !isMessageOrigin(provenance.origin)) {
    return undefined;
  }
  const narrowed = moreOutsideOrigin(provenance.origin, callingRun.origin);
  return { ...callingRun, origin: narrowed };
}

export type GatewayApplyClient = {
  connect?: { scopes?: unknown } | null;
  internal?: {
    apiKeyCaller?: unknown;
    app?: { id?: string; name?: string; actsAsOwner?: boolean } | null;
  } | null;
} | null;

/**
 * Derive the approving `TurnOrigin` for the Backups page `backup.import.apply`
 * RPC after `verifyReauthProof` passes. Grants operator origin only for an
 * owner-bearing connection (never an API key caller or a non-owner app).
 */
export function resolveGatewayApplyApprovingTurn(
  client: GatewayApplyClient | undefined,
  reauthOk: boolean,
): TurnOrigin | undefined {
  if (!reauthOk || !client || client.internal?.apiKeyCaller) {
    return undefined;
  }
  const scopes = Array.isArray(client.connect?.scopes) ? client.connect.scopes : [];
  const owner = connectionCarriesOwnerAuthority({
    scopes,
    ...appSenderFields(client as Parameters<typeof appSenderFields>[0]).ownerConnection,
  });
  if (!owner) {
    return undefined;
  }
  return {
    origin: resolveEntryOrigin({ senderIsOwner: true, ownerAuthoritySource: "connection" }),
    passedOn: false,
  };
}

/**
 * Count declared schedule triggers in a flow's `FLOW.md` source using the same
 * parser and schedule predicate (`parseFlow` + `isFlowScheduleDeclaration`)
 * that trigger restoration uses on apply. Never trusts `build.json`.
 */
export function countDeclaredFlowScheduleTriggers(flowMdContent: string): number {
  const parsed = parseFlow(flowMdContent, "FLOW.md");
  if (parsed.triggers.length > 0) {
    return parsed.triggers.filter((declaration) =>
      isFlowScheduleDeclaration({ ...declaration.raw, type: declaration.type }),
    ).length;
  }
  const triggerText = parsed.trigger?.trim() ?? "";
  if (!triggerText) {
    return 0;
  }
  const inferred = inferTriggerType(triggerText);
  return isFlowScheduleDeclaration({ type: inferred }) ? 1 : 0;
}

/**
 * Single source of truth for whether an imported job bundle is `active` (and
 * therefore arrives switched off on a merge and counted on the confirm card).
 */
export function isImportedActiveJobBundle(bundle: unknown): boolean {
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
    return false;
  }
  const job = (bundle as { job?: unknown }).job;
  return Boolean(
    job && typeof job === "object" && !Array.isArray(job) && (job as { status?: unknown }).status === "active",
  );
}

function parseOrchestratorJson(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // fall through to empty object
    }
  }
  return {};
}

/**
 * On a merge, put an imported job into a non-running state that the
 * orchestrator sweep (`listJobsForOrchestratorSweep`) skips and the operator
 * can resume (`job_resume` / `resumeJobLifecycle`):
 * - `active` -> `cancelled`, `needsResume: false`, `cancellationNotifiedAt` set;
 * - already `completed` / `cancelled` with an operator/creator session -> ensure
 *   terminal notification timestamp is set so the sweep does not fire a
 *   spurious callback on the target Arc.
 */
export function disableImportedJobForMerge(job: Record<string, unknown>, nowIso: string): void {
  if (job.status === "active") {
    const orchestrator = parseOrchestratorJson(job.orchestrator);
    orchestrator.needsResume = false;
    delete orchestrator.needsResumeReason;
    delete orchestrator.needsResumeSince;
    if (!orchestrator.cancellationNotifiedAt && !orchestrator.cancellationNotifyAbandonedAt) {
      orchestrator.cancellationNotifiedAt = nowIso;
    }
    job.status = "cancelled";
    job.orchestrator = JSON.stringify(orchestrator);
    return;
  }
  const hasSession = Boolean(job.operatorSession || job.createdBySession);
  if (!hasSession) {
    return;
  }
  if (job.status === "completed") {
    const orchestrator = parseOrchestratorJson(job.orchestrator);
    if (!orchestrator.completionNotifiedAt && !orchestrator.completionNotifyAbandonedAt) {
      orchestrator.completionNotifiedAt = nowIso;
      job.orchestrator = JSON.stringify(orchestrator);
    }
  } else if (job.status === "cancelled") {
    const orchestrator = parseOrchestratorJson(job.orchestrator);
    if (!orchestrator.cancellationNotifiedAt && !orchestrator.cancellationNotifyAbandonedAt) {
      orchestrator.cancellationNotifiedAt = nowIso;
      job.orchestrator = JSON.stringify(orchestrator);
    }
  }
}
