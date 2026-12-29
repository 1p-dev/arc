// A restore's own state, kept beside its import row in `backup_imports.restoreJson`.
//
// The workbench's import row predates full restore and holds the status, the
// preview diff and the resolution. A full restore adds a phase, progress, the
// preview summary with its blockers, the digest of the plan the operator
// reviewed, the hold and the Finish setting up checklist. Every one of those is
// a shared contract shape (`full-contracts.ts`); this record only groups them,
// and it survives the restore's restart because it lives in the target's
// orchestration store, whose `backup_imports` rows the restore never replaces.
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Restore").

import type {
  FinishChecklistItem,
  FullRestoreLeftOut,
  HeldItem,
  ImportExistingProject,
  ImportPhase,
  ImportPreviewSummary,
  ImportResolutionV7,
  ImportSource,
  ImportStatusResponse,
  StoppedRestoreLeft,
  PreviewItemProblem,
  RestoreHold,
} from "./full-contracts.js";
import { emitImportEvent } from "./job-events.js";
import { isPullImport, pullPreview, pullSourceHost } from "./move/readers.js";
import { getImport, updateImportRestoreJson, type ImportRecord } from "./registry.js";

/** What a restore keeps beside its import row. */
export interface ImportRestoreState {
  /** Record format version. */
  v: 1;
  /** Current phase, for the Restore tab's progress line. */
  phase: ImportPhase;
  /** Entities applied against the total during apply. */
  progress: { entitiesDone: number; entitiesTotal: number };
  /** How the parts arrive; set by whoever creates the import. */
  source: ImportSource;
  /** The preview summary once a preview finished. */
  preview: ImportPreviewSummary | null;
  /** Every item the preview found it cannot restore (the summary names the first few); paged by the `backup_status` tool. */
  itemProblems?: PreviewItemProblem[];
  /** The plan the operator reviewed, by digest, with the resolution it was built from. */
  plan: { digest: string; resolution: ImportResolutionV7 } | null;
  /** The hold of a full restore, until and after Go live. */
  hold: RestoreHold | null;
  /** The Finish setting up checklist after a full restore. */
  checklist: FinishChecklistItem[];
  /** When the import was first unlocked: a later ask for its passphrase is asking again (a restart forgot it). */
  unlockedAt?: string;
  /** Exact Vault item id that unlocked this import through `unlockForAgent` (never set by params or the page). */
  unlockVaultItemId?: string | null;
  /** Exact Vault item id that supplied the move code in `runAgentPull` (never set by params, typed codes, failed pulls, or the page). */
  moveCodeVaultItemId?: string | null;
  /** Set only by an agent's verified full-restore apply; cleared one-shot when post-restart Go live runs. */
  autoGoLive?: { actor: string } | null;
  /** Total staged part bytes recorded as parts arrive, so status reads never stat disk. */
  bytesReceived?: number;
  /** Final item counts recorded when apply commits (`import-background.ts`). */
  applyResult?: { applied: number; skipped: number };
  /** The projects already here that an import of chosen items reached (`import-existing-projects.ts`). */
  existingProjects?: ImportExistingProject[];
  /** A full restore began to be applied. Projects, agents and files are written outside its transaction, so a restart can leave some. */
  fullRestoreBegan?: true;
  /** A full restore's items were saved; written in their own transaction (`import-run.ts`). */
  itemsSaved?: true;
  /** The restart put the restore in place except for some steps (`restore-reconcile.ts`). */
  someStepsFailed?: true;
  /** Arc restarted, but what the boot step did was not recorded (`restore-reconcile.ts`). */
  outcomeUnknown?: true;
  /**
   * Every non-instance item a full restore did not restore, grouped by why
   * (empty groups when every item came in; absent on merges and older records).
   */
  notRestored?: FullRestoreLeftOut;
}

function derivedPhase(status: ImportRecord["status"]): ImportPhase {
  switch (status) {
    case "uploading":
      return "receiving";
    case "staged":
      return "checking";
    case "previewing":
    case "previewed":
      return "previewing";
    case "applying":
      return "applying";
    case "awaiting_restart":
      return "restarting";
    default:
      return "done";
  }
}

/** The restore state of an import, or a fresh one derived from its status when it has none yet. */
export function readRestoreState(rec: ImportRecord): ImportRestoreState {
  const fallback: ImportRestoreState = {
    v: 1,
    phase: derivedPhase(rec.status),
    progress: { entitiesDone: 0, entitiesTotal: 0 },
    source: "upload",
    preview: null,
    plan: null,
    hold: null,
    checklist: [],
  };
  if (!rec.restoreJson) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(rec.restoreJson) as Partial<ImportRestoreState>;
    return parsed && typeof parsed === "object" && parsed.v === 1 ? { ...fallback, ...parsed } : fallback;
  } catch {
    return fallback;
  }
}

/** Where an import may still hold things down: waiting for its restart, or restored (whole or with steps to look at), which Go live releases. */
const HOLDING_STATUSES: ReadonlySet<string> = new Set(["awaiting_restart", "applied", "needs_attention"]);

/**
 * The hold an import still keeps down, or null: one recorded and not yet
 * released, on an import Go live can release (after its restart, if it is
 * still waiting for it). While there is one, the import may not be cancelled,
 * and the hold marker it owns stays.
 */
export function unreleasedHold(rec: ImportRecord): RestoreHold | null {
  const hold = readRestoreState(rec).hold;
  return hold && !hold.releasedAt && HOLDING_STATUSES.has(rec.status) ? hold : null;
}

/** Read-modify-write of an import's restore state; returns the state written. */
export function patchRestoreState(
  importId: string,
  patch: Partial<Omit<ImportRestoreState, "v">> | ((state: ImportRestoreState) => ImportRestoreState),
): ImportRestoreState {
  const rec = getImport(importId);
  if (!rec) {
    throw new Error(`import not found: ${importId}`);
  }
  const current = readRestoreState(rec);
  const next = typeof patch === "function" ? patch(current) : { ...current, ...patch, v: 1 as const };
  updateImportRestoreJson(importId, JSON.stringify(next));
  if (next.phase !== current.phase) {
    emitImportEvent({ kind: "phaseChanged", importId, status: rec.status, phase: next.phase });
  }
  return next;
}

/**
 * Records the first time an import is unlocked, beside its import row, so the
 * record outlives the passphrase: the passphrase lives only in memory, and
 * once a restart forgets it, `backup.import.status` says it is wanted again
 * (`unlockedBefore`) rather than for the first time.
 */
export function noteImportUnlocked(importId: string, at: Date = new Date()): void {
  const rec = getImport(importId);
  if (!rec || readRestoreState(rec).unlockedAt) {
    return;
  }
  patchRestoreState(importId, { unlockedAt: at.toISOString() });
}

/** Statuses in which the restore still reads the import's parts. */
const READS_PARTS: ReadonlySet<string> = new Set(["uploading", "staged", "previewing", "previewed"]);

/**
 * True when an encrypted import's parts still have to be read and this
 * process holds no passphrase for it: none was entered yet, or a restart
 * forgot it (it is only ever held in memory). The page then asks for it in
 * place, against the parts already staged.
 */
async function needsPassphrase(rec: ImportRecord): Promise<boolean> {
  if (!READS_PARTS.has(rec.status)) {
    return false;
  }
  const [{ isImportEncrypted }, { isImportUnlocked }] = await Promise.all([
    import("./import-staging.js"),
    import("./import-unlock.js"),
  ]);
  return isImportEncrypted(rec.id) && !isImportUnlocked(rec.id);
}

/** The fresh checks now running, by the traces they leave out: callers that ask meanwhile share one. */
const runningFreshChecks = new Map<string, Promise<boolean>>();

/**
 * True when another full restore is refused here for certain. A store that can't be read refuses one too, but only
 * until it can be read again, so on its own it is not certain. For a restore an agent started, the chat and set-up
 * that agent's restore may stand beside don't count, as they didn't when it began.
 */
function refusesFullRestore(rec: ImportRecord, state: ImportRestoreState): Promise<boolean> {
  const { unlockVaultItemId, moveCodeVaultItemId } = state;
  const key = JSON.stringify(
    rec.startedBySessionKey ? [rec.startedBySessionKey, unlockVaultItemId, moveCodeVaultItemId] : [],
  );
  const running = runningFreshChecks.get(key);
  if (running) {
    return running;
  }
  const check = (async () => {
    const { checkFresh, ownTracesFromRestoreState, UNREADABLE_STORE_EXAMPLE } = await import("./fresh-check.js");
    const result = await checkFresh(
      undefined,
      undefined,
      rec.startedBySessionKey ? ownTracesFromRestoreState(state, rec.startedBySessionKey) : undefined,
    );
    return !result.fresh && result.findings.some((found) => !found.examples.includes(UNREADABLE_STORE_EXAMPLE));
  })().finally(() => runningFreshChecks.delete(key));
  runningFreshChecks.set(key, check);
  return check;
}

/** True for a full restore that began to be applied and stopped. */
function fullRestoreStopped(rec: ImportRecord, state: ImportRestoreState): boolean {
  return Boolean(state.fullRestoreBegan) && (rec.status === "failed" || rec.status === "needs_attention");
}

/** What a stopped full restore left here, when another one is refused for certain; undefined in every other case. */
async function stoppedRestoreLeft(
  rec: ImportRecord,
  state: ImportRestoreState,
): Promise<StoppedRestoreLeft | undefined> {
  if (!fullRestoreStopped(rec, state)) {
    return undefined;
  }
  try {
    if (!(await refusesFullRestore(rec, state))) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  if (state.someStepsFailed) {
    return "most";
  }
  return state.itemsSaved && !state.outcomeUnknown ? "items" : "unknown";
}

/**
 * `backup.import.status`: the import as the Restore tab and the `backup_status`
 * tool read it. A pull reports its source and the old instance's host from the
 * code, and until its first part is staged its preview is the one built from
 * the old instance's listing. `errorCode` says what the operator must do
 * before it can go on.
 */
export async function buildImportStatusResponse(rec: ImportRecord): Promise<ImportStatusResponse> {
  const state = readRestoreState(rec);
  const pull = isPullImport(rec.id);
  const sourceHost = pull ? pullSourceHost(rec.id) : null;
  const hasError = typeof rec.error === "string" && rec.error.trim().length > 0;
  const left = await stoppedRestoreLeft(rec, state);
  const locked = !hasError && (await needsPassphrase(rec));
  return {
    importId: rec.id,
    status: rec.status,
    phase: state.phase,
    source: pull ? "pull" : state.source,
    progress: state.progress,
    // Per-part receipt belongs to the transport lane (upload and pull); until
    // it records parts, the Restore tab reads its own upload progress.
    parts: [],
    preview: state.preview ?? (pull ? await pullPreview(rec.id) : null),
    hold: state.hold,
    checklist: state.checklist,
    error: rec.error,
    ...(locked ? { errorCode: "passphrase_required" as const } : {}),
    ...(locked && state.unlockedAt ? { unlockedBefore: true } : {}),
    ...(sourceHost ? { sourceHost } : {}),
    ...(rec.status === "applied" && state.existingProjects?.length ? { existingProjects: state.existingProjects } : {}),
    ...(left ? { stoppedRestoreLeft: left } : {}),
    ...(!left && rec.startedBySessionKey && fullRestoreStopped(rec, state) ? { tryAgainInChat: true as const } : {}),
    ...(state.notRestored !== undefined ? { notRestored: state.notRestored } : {}),
  };
}

const HELD_ITEM_KINDS_WITH_OPTIONAL_NAME = new Set<HeldItem["kind"]>([
  "scheduledTask",
  "flowTrigger",
  "webhook",
  "phoneLine",
  "hostedApp",
]);

function redactHeldItemForPlatformCaller(item: HeldItem): HeldItem {
  if (!HELD_ITEM_KINDS_WITH_OPTIONAL_NAME.has(item.kind) || !("name" in item) || item.name === undefined) {
    return item;
  }
  const copy = { ...item };
  delete (copy as { name?: string }).name;
  return copy;
}

/** Shape of `backup.import.status` returned to software platform callers. */
export function redactImportStatusForPlatformCaller(response: ImportStatusResponse): ImportStatusResponse {
  const out: ImportStatusResponse = { ...response };
  delete out.notRestored;
  if (out.hold) {
    const holdCopy = { ...out.hold, items: out.hold.items.map(redactHeldItemForPlatformCaller) };
    delete holdCopy.failed;
    out.hold = holdCopy;
  }
  if (typeof out.error === "string" && out.error.startsWith("Go live could not switch on everything:")) {
    out.error = "Go live could not switch on everything.";
  }
  return out;
}
