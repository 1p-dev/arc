// The Restore tab's one state machine, shared by both ways a backup arrives:
// files dropped on the drop zone (DropZone.tsx) and a pull from another Arc
// (lane 6's PullPanel, mounted through move-mount.tsx). Pure: no fetches, no
// timers. The controller (useRestoreFlow.ts) turns RPC answers and browser
// events into actions; the tab renders `state.phase`.
//
// Every state the plan lists (private-repo/1p/plans/backup-restore/sections/03-full-export-import.md,
// "UI") is a phase here. A phase is DERIVED after every action from the facts
// the state holds (what was dropped, what is uploading, what the runtime last
// said), so two sources of truth can never disagree about where we are.

import type {
  FreshCheckFinding,
  FreshCheckResult,
  FullRestoreLeftOut,
  HeldItem,
  ImportPhase,
  ImportSource,
  ImportStatusResponse,
  ManifestSummaryV7,
  MoveRefusal,
  MoveRefusalDetail,
  PreviewBlocker,
  PullState,
  PullStatusResponse,
  ReplacedBuiltIns,
  RestoreItemNameGroup,
  RestoreUnrestoredGroup,
} from "@/gateway/backupApi";
import {
  FRESH_FINDING_GROUP_WORDS,
  FRESH_STORE_WORDS,
  PREVIEW_BLOCKER_WORDS,
  PREVIEW_ITEM_PROBLEM_WORDS,
  REPLACED_BUILT_IN_WORDS,
  UNRESTORABLE_BACKUP_WORDS,
  describeMoveRefusal,
  quoteBackupName,
  wordsFor,
  type FreshFindingGroup,
} from "@/gateway/backupWords";

export type RestorePhase =
  // Restore from files
  | "idle"
  | "draggingOver"
  | "reading"
  | "wrongFile"
  | "missingPart"
  | "duplicate"
  | "twoBackups"
  | "damagedPart"
  | "uploading"
  // Pull from another Arc
  | "pullChecking"
  | "pullRefused"
  | "pullOwnCode"
  | "pullUnreachable"
  | "pullNoPublicAddress"
  | "pullPartTooLarge"
  | "pullSummary"
  | "pulling"
  // Either way in
  | "passphraseNeeded"
  | "wontFit"
  | "tooNew"
  | "tooOld"
  | "instanceInUse"
  // The backup asks for writes a restore never makes: not restorable whole.
  | "unrestorable"
  | "checking"
  // The check (the preview) stopped: its reason, and Check again.
  | "checkFailed"
  | "preview"
  | "merge"
  | "restoring"
  | "restarting"
  | "done"
  | "failed";

/** Restore everything (the Restore tab) or pick items to merge ("Import chosen items"). */
export type RestoreIntent = "restore" | "chosen";

/** A part the operator dropped, identified in the browser by part-reader.ts. */
export interface DroppedPart {
  /** Canonical file name, the part's identity and its upload name. */
  key: string;
  /** Name as dropped, which may carry a browser's " (1)" suffix. */
  name: string;
  file: File;
  exportId: string;
  partNumber: number;
  encrypted: boolean;
  bytes: number;
  /** How it was identified: its own `part.json`, or its name (encrypted parts). */
  identifiedBy: "header" | "name";
  /** When the backup was made, from `part.json`; null when known by name only. */
  createdAt: string | null;
  /** Base64 `age` header of an encrypted part, for unlocking before the upload. */
  ageHeaderBase64: string | null;
}

/** The prepared-set manifest, when it was dropped with the parts. */
export interface DroppedManifest {
  key: string;
  name: string;
  file: File;
  exportId: string;
  encrypted: boolean;
  /** Parts in the set, when the manifest could be read (not encrypted). */
  partCount: number | null;
  summary: ManifestSummaryV7 | null;
}

export type RejectReason =
  | "notBackup"
  | "duplicate"
  | "otherBackup"
  | "unreadable"
  | "renamedEncrypted"
  | "zipOfParts"
  /** A backup downloaded as one file that was cut short: the name says what is missing. */
  | "cutShort";

export interface RejectedFile {
  name: string;
  reason: RejectReason;
}

export type PartUploadState = "queued" | "uploading" | "paused" | "done" | "failed";

export interface PartUpload {
  bytes: number;
  bytesDone: number;
  state: PartUploadState;
  error: string | null;
}

/** The pull's own facts, before the import's phases take over. */
export interface PullFacts {
  /** "checking" while the pasted code is being claimed; then the runtime's state. */
  state: "checking" | PullState;
  refusal: MoveRefusal | null;
  refusalDetail: MoveRefusalDetail | null;
  summary: ManifestSummaryV7 | null;
  encrypted: boolean;
  /** The old instance's host from the code's origin, which the code proves; null until the code is claimed. */
  sourceHost: string | null;
  parts: PullStatusResponse["parts"];
}

export interface RestoreState {
  phase: RestorePhase;
  intent: RestoreIntent;
  source: ImportSource | null;
  importId: string | null;
  /** The backup being restored: the first accepted part's export id. */
  exportId: string | null;
  parts: DroppedPart[];
  manifest: DroppedManifest | null;
  /** Files the last drop turned away, and why. */
  rejected: RejectedFile[];
  /** Parts of a second backup, held until the operator picks one. */
  otherParts: DroppedPart[];
  uploads: Record<string, PartUpload>;
  paused: boolean;
  dragging: boolean;
  reading: boolean;
  /** Free bytes on the staging filesystem, from `backup.import.create`. */
  freeBytes: number | null;
  unlock: { status: "none" | "needed" | "checking" | "wrong" | "unlocked"; error: string | null };
  server: ImportStatusResponse | null;
  pull: PullFacts | null;
  /** The runtime went away while restoring: the one restart. */
  connectionLost: boolean;
  /** Go live's answer: what it enabled, what it could not switch on, and whether it restarts Player One. */
  goLive: { status: "idle" | "working" | "done"; enabled: HeldItem[]; failed: string[]; restarting: boolean };
  error: string | null;
}

export type RestoreAction =
  | { type: "intent"; intent: RestoreIntent }
  | { type: "drag"; over: boolean }
  | { type: "files/reading" }
  | { type: "files/read"; parts: DroppedPart[]; manifest: DroppedManifest | null; rejected: RejectedFile[] }
  | { type: "files/keepBackup"; exportId: string }
  | { type: "import/created"; importId: string; freeBytes: number | null; source: ImportSource }
  | { type: "import/opened"; importId: string }
  | { type: "upload/progress"; key: string; bytesDone: number }
  | { type: "upload/state"; key: string; state: PartUploadState; error?: string | null }
  | { type: "upload/pause" }
  | { type: "upload/resume" }
  | { type: "unlock/start" }
  | { type: "unlock/ok" }
  | { type: "unlock/wrong" }
  | { type: "unlock/error"; message: string }
  | { type: "server/status"; status: ImportStatusResponse }
  | { type: "server/lost" }
  | { type: "server/back" }
  | { type: "pull/checking" }
  | { type: "pull/started"; importId: string; summary: ManifestSummaryV7; encrypted: boolean; sourceHost: string }
  | { type: "pull/confirmed" }
  | { type: "pull/status"; status: PullStatusResponse }
  | { type: "pull/refused"; refusal: MoveRefusal; detail?: MoveRefusalDetail | null }
  | { type: "merge/open" }
  | { type: "golive/start" }
  | { type: "golive/done"; enabled: HeldItem[]; failed: string[]; restarting: boolean }
  | { type: "golive/failed"; message: string }
  | { type: "failed"; message: string }
  | { type: "reset" };

export function initialRestoreState(intent: RestoreIntent = "restore"): RestoreState {
  return {
    phase: "idle",
    intent,
    source: null,
    importId: null,
    exportId: null,
    parts: [],
    manifest: null,
    rejected: [],
    otherParts: [],
    uploads: {},
    paused: false,
    dragging: false,
    reading: false,
    freeBytes: null,
    unlock: { status: "none", error: null },
    server: null,
    pull: null,
    connectionLost: false,
    goLive: { status: "idle", enabled: [], failed: [], restarting: false },
    error: null,
  };
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

/** Parts the drop zone still needs: gaps below the highest part, or up to the manifest's count. */
export function missingPartNumbers(state: Pick<RestoreState, "parts" | "manifest" | "server">): number[] {
  const blocker = state.server?.preview?.blockers.find((b) => b.code === "missing_parts");
  const fromServer = blocker?.detail && Array.isArray(blocker.detail.missing)
    ? (blocker.detail.missing as unknown[]).filter((n): n is number => typeof n === "number")
    : null;
  const have = new Set(state.parts.map((part) => part.partNumber));
  if (fromServer && fromServer.length > 0) {
    return fromServer.filter((n) => !have.has(n));
  }
  // A reopened import (`?import=`) knows which parts the runtime still waits for.
  const waiting = (state.server?.parts ?? [])
    .filter((part) => part.state === "waiting" || part.state === "failed")
    .map((part) => part.partNumber)
    .filter((n) => !have.has(n));
  if (state.parts.length === 0) return waiting;
  const highest = Math.max(state.manifest?.partCount ?? 0, ...have);
  const missing = new Set(waiting);
  for (let n = 1; n <= highest; n += 1) {
    if (!have.has(n)) missing.add(n);
  }
  return [...missing].sort((a, b) => a - b);
}

export function totalDroppedBytes(state: Pick<RestoreState, "parts" | "manifest">): number {
  return state.parts.reduce((sum, part) => sum + part.bytes, 0) + (state.manifest?.file.size ?? 0);
}

/** Bytes sent and to send, across every part and the manifest. */
export function uploadTotals(state: Pick<RestoreState, "uploads">): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const upload of Object.values(state.uploads)) {
    done += upload.bytesDone;
    total += upload.bytes;
  }
  return { done, total };
}

/** The part the upload should send next: the last part first, so the runtime reads the summary before gigabytes move. */
const SENDING_PHASES: ReadonlySet<RestorePhase> = new Set(["uploading", "draggingOver", "missingPart"]);

export function nextUploadKey(state: RestoreState): string | null {
  // Never while the backup is refused, locked, split between two backups or too big.
  if (state.paused || !SENDING_PHASES.has(state.phase)) return null;
  if (!state.importId || Object.values(state.uploads).some((upload) => upload.state === "uploading")) return null;
  const queued = (key: string) => state.uploads[key]?.state === "queued";
  if (state.manifest && queued(state.manifest.key)) return state.manifest.key;
  const byNumber = [...state.parts].sort((a, b) => b.partNumber - a.partNumber);
  const last = byNumber[0];
  if (last && queued(last.key)) return last.key;
  const rest = [...state.parts].sort((a, b) => a.partNumber - b.partNumber);
  return rest.find((part) => queued(part.key))?.key ?? null;
}

const BLOCKER_PRIORITY: PreviewBlocker["code"][] = [
  "foreign_part",
  "missing_parts",
  "integrity",
  "passphrase_required",
  "wrong_passphrase",
  "too_new",
  "too_old",
  "wont_fit",
  "not_fresh",
];

function blockerPhase(blocker: PreviewBlocker["code"], intent: RestoreIntent): RestorePhase {
  switch (blocker) {
    case "foreign_part":
      return "twoBackups";
    case "missing_parts":
      return "missingPart";
    case "integrity":
      return "damagedPart";
    case "passphrase_required":
    case "wrong_passphrase":
      return "passphraseNeeded";
    case "too_new":
      return "tooNew";
    case "too_old":
      return intent === "chosen" ? "merge" : "tooOld";
    case "wont_fit":
      return "wontFit";
    case "not_fresh":
      // "Import chosen items" never replaces the instance, so an instance in
      // use is no obstacle to it.
      return intent === "chosen" ? "merge" : "instanceInUse";
  }
}

const RESTORING_PHASES: ReadonlySet<ImportPhase> = new Set(["applying", "stagingInstance", "restarting", "reconciling"]);

function refusalPhase(refusal: MoveRefusal): RestorePhase {
  switch (refusal) {
    case "invalid_code":
    case "expired":
    case "revoked":
    case "already_claimed":
      return "pullRefused";
    case "own_code":
      return "pullOwnCode";
    case "unreachable":
      return "pullUnreachable";
    case "no_public_address":
      return "pullNoPublicAddress";
    case "part_too_large":
      return "pullPartTooLarge";
    case "too_new":
      return "tooNew";
  }
}

/** A blocker that stops only the `instance` part, which Import chosen items leaves out. */
function instanceOnly(blocker: PreviewBlocker): boolean {
  return blocker.detail !== null && blocker.detail.instanceOnly === true;
}

function serverPhase(state: RestoreState, server: ImportStatusResponse): RestorePhase | null {
  if (server.status === "failed" || server.status === "needs_attention") return "failed";
  if (server.status === "cancelled") return "idle";
  if (server.phase === "done" || server.status === "applied") return "done";
  if (server.status === "awaiting_restart" || server.phase === "restarting") return "restarting";
  // A preview that stopped hands the import back as staged with its reason,
  // and nothing asks again by itself: say why, and offer Check again.
  if (server.status === "staged" && server.error && !server.preview) return "checkFailed";
  if (RESTORING_PHASES.has(server.phase) || server.status === "applying") {
    return state.connectionLost ? "restarting" : "restoring";
  }
  // Instance-only blockers stop a full restore, not Import chosen items
  // (which leaves the instance part out).
  const blockers = (server.preview?.blockers ?? []).filter(
    (blocker) =>
      !(
        state.intent === "chosen" &&
        (blocker.code === "too_old" ||
          blocker.code === "not_fresh" ||
          (blocker.code === "integrity" && instanceOnly(blocker)))
      ),
  );
  const first = BLOCKER_PRIORITY.find((code) => blockers.some((b) => b.code === code));
  if (first === "integrity" && blockers.filter((b) => b.code === "integrity").every(instanceOnly)) {
    return "unrestorable";
  }
  if (first) {
    if ((first === "passphrase_required" || first === "wrong_passphrase") && state.unlock.status === "unlocked") {
      // Unlocked since the preview ran; the next preview clears it.
      return "checking";
    }
    return blockerPhase(first, state.intent);
  }
  if (server.preview && (server.status === "previewed" || server.status === "staged")) {
    return state.intent === "chosen" || !server.preview.fullRestore ? "merge" : "preview";
  }
  if (server.status === "previewing" || server.phase === "checking" || server.phase === "previewing" || server.status === "staged") {
    return "checking";
  }
  return null;
}

/** Pull states before any part moves: the pull panel's screens, whatever the runtime's import says. */
const PULL_BEFORE_PARTS: ReadonlySet<PullFacts["state"]> = new Set(["checking", "claiming", "awaitingConfirmation", "refused"]);

function unlockPending(state: RestoreState): boolean {
  return state.unlock.status === "needed" || state.unlock.status === "checking" || state.unlock.status === "wrong";
}

/**
 * True when the passphrase is asked for again rather than for the first time:
 * only when the runtime says it wants it (`passphrase_required`) for an import
 * it unlocked before (`unlockedBefore`), which a restart forgot. A first ask,
 * a pull's included, is never worded as asking again.
 */
export function passphraseAskedAgain(state: RestoreState): boolean {
  return state.server?.errorCode === "passphrase_required" && state.server.unlockedBefore === true;
}

/** Where the Restore tab is, from the facts. */
export function derivePhase(state: RestoreState): RestorePhase {
  if (state.error) return "failed";
  const server = state.server;
  // A restore with steps to look at stays on its failure, which also offers
  // Go live while it holds anything (`holdAwaitingGoLive`).
  if (server && (server.status === "failed" || server.status === "needs_attention")) return "failed";
  if (state.goLive.status === "done") return "done";
  if (
    state.connectionLost &&
    server &&
    (RESTORING_PHASES.has(server.phase) || server.status === "awaiting_restart" || server.status === "applying")
  ) {
    return "restarting";
  }

  // A pull before its parts move: checking the code, a refusal, the passphrase
  // and the confirmation screen (which shows the preview's blockers itself).
  if (state.source === "pull" && state.pull && (state.pull.refusal || PULL_BEFORE_PARTS.has(state.pull.state))) {
    if (state.pull.refusal) return refusalPhase(state.pull.refusal);
    if (state.pull.state === "checking" || state.pull.state === "claiming") return "pullChecking";
    if (unlockPending(state)) return "passphraseNeeded";
    return "pullSummary";
  }

  // The runtime cannot read the parts until the passphrase is entered again
  // (Player One restarted, say): ask for it in place, against the parts already there.
  if (server?.errorCode === "passphrase_required" && unlockPending(state)) return "passphraseNeeded";

  // The runtime's word wins once it has one, except while parts are still
  // arriving: then the arrival is what the operator is watching.
  const receiving = !server || server.phase === "receiving";
  if (server && !receiving) {
    const fromServer = serverPhase(state, server);
    if (fromServer) return fromServer;
  }
  if (server && receiving) {
    const blockers = server.preview?.blockers ?? [];
    if (blockers.some((b) => b.code === "not_fresh") && state.intent === "restore") return "instanceInUse";
    if (blockers.some((b) => b.code === "too_new")) return "tooNew";
    if (blockers.some((b) => b.code === "too_old") && state.intent === "restore") return "tooOld";
    if (blockers.some((b) => b.code === "wont_fit")) return "wontFit";
  }

  // A pull whose parts are moving, or a reopened one the panel has not reported on yet.
  if (state.source === "pull") {
    if (state.pull?.state === "failed") return "failed";
    if (unlockPending(state)) return "passphraseNeeded";
    return server || state.pull ? "pulling" : "pullChecking";
  }

  // Files dropped here.
  if (state.otherParts.length > 0) return "twoBackups";
  if (unlockPending(state)) return "passphraseNeeded";
  if (state.freeBytes !== null && state.parts.length > 0 && totalDroppedBytes(state) > state.freeBytes) {
    const started = Object.values(state.uploads).some((upload) => upload.state !== "queued");
    if (!started) return "wontFit";
  }
  const uploads = Object.values(state.uploads);
  const inFlight = uploads.some((u) => u.state === "queued" || u.state === "uploading" || u.state === "paused");
  if (inFlight && state.importId) return state.dragging ? "draggingOver" : "uploading";
  if (uploads.some((u) => u.state === "failed")) return "uploading";
  if (state.reading) return "reading";
  if (state.dragging) return "draggingOver";
  if (missingPartNumbers(state).length > 0 && (state.parts.length > 0 || server?.phase === "receiving")) {
    return "missingPart";
  }
  if (state.parts.length === 0 && state.rejected.length > 0) {
    return state.rejected.every((file) => file.reason === "duplicate") ? "duplicate" : "wrongFile";
  }
  if (state.parts.length > 0 && !state.importId) return "uploading";
  if (state.parts.length > 0) return "checking";
  return "idle";
}

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

function withPhase(state: RestoreState): RestoreState {
  const phase = derivePhase(state);
  return phase === state.phase ? state : { ...state, phase };
}

function acceptFiles(
  state: RestoreState,
  parts: DroppedPart[],
  manifest: DroppedManifest | null,
  rejected: RejectedFile[],
): RestoreState {
  const accepted = [...state.parts];
  const other = [...state.otherParts];
  const turnedAway = [...rejected];
  const uploads = { ...state.uploads };
  const have = new Set(accepted.map((part) => part.key));
  let exportId = state.exportId;

  for (const part of [...parts].sort((a, b) => a.partNumber - b.partNumber)) {
    if (!exportId) exportId = part.exportId;
    if (part.exportId !== exportId) {
      // Once parts are moving, a second backup cannot join; before then the
      // operator picks which one (files/keepBackup).
      if (state.importId) turnedAway.push({ name: part.name, reason: "otherBackup" });
      else if (!other.some((held) => held.key === part.key)) other.push(part);
      continue;
    }
    if (have.has(part.key)) {
      turnedAway.push({ name: part.name, reason: "duplicate" });
      continue;
    }
    have.add(part.key);
    accepted.push(part);
    // A part is queued the moment it is accepted; the upload waits for the
    // import, the unlock and the free-space check (nextUploadKey).
    uploads[part.key] = uploads[part.key] ?? { bytes: part.bytes, bytesDone: 0, state: "queued", error: null };
  }

  let nextManifest = state.manifest;
  if (manifest) {
    if (!exportId) exportId = manifest.exportId;
    if (manifest.exportId !== exportId) {
      turnedAway.push({ name: manifest.name, reason: "otherBackup" });
    } else if (state.manifest) {
      turnedAway.push({ name: manifest.name, reason: "duplicate" });
    } else {
      nextManifest = manifest;
      uploads[manifest.key] = { bytes: manifest.file.size, bytesDone: 0, state: "queued", error: null };
    }
  }

  const encrypted = accepted.some((part) => part.encrypted) || Boolean(nextManifest?.encrypted);
  const unlock =
    encrypted && state.unlock.status === "none" ? { status: "needed" as const, error: null } : state.unlock;

  return {
    ...state,
    source: state.source ?? "upload",
    exportId,
    parts: accepted.sort((a, b) => a.partNumber - b.partNumber),
    manifest: nextManifest,
    otherParts: other,
    rejected: turnedAway,
    uploads,
    unlock,
    reading: false,
    dragging: false,
  };
}

export function restoreReducer(state: RestoreState, action: RestoreAction): RestoreState {
  switch (action.type) {
    case "intent":
      return action.intent === state.intent ? state : withPhase({ ...state, intent: action.intent });
    case "drag":
      return withPhase({ ...state, dragging: action.over });
    case "files/reading":
      return withPhase({ ...state, reading: true, dragging: false, rejected: [] });
    case "files/read":
      return withPhase(acceptFiles(state, action.parts, action.manifest, action.rejected));
    case "files/keepBackup": {
      const keep = [...state.parts, ...state.otherParts].filter((part) => part.exportId === action.exportId);
      const dropped = [...state.parts, ...state.otherParts].filter((part) => part.exportId !== action.exportId);
      const uploads = { ...state.uploads };
      for (const part of dropped) delete uploads[part.key];
      const base: RestoreState = { ...state, parts: [], otherParts: [], exportId: action.exportId, uploads, rejected: [] };
      const manifest = state.manifest && state.manifest.exportId === action.exportId ? state.manifest : null;
      if (!manifest && state.manifest) delete uploads[state.manifest.key];
      return withPhase(acceptFiles({ ...base, manifest: null }, keep, manifest, []));
    }
    case "import/created":
      return withPhase({ ...state, importId: action.importId, freeBytes: action.freeBytes, source: action.source });
    case "import/opened":
      return withPhase({ ...state, importId: action.importId });
    case "upload/progress": {
      const upload = state.uploads[action.key];
      if (!upload) return state;
      return withPhase({
        ...state,
        uploads: { ...state.uploads, [action.key]: { ...upload, bytesDone: Math.min(action.bytesDone, upload.bytes) } },
      });
    }
    case "upload/state": {
      const upload = state.uploads[action.key];
      if (!upload) return state;
      return withPhase({
        ...state,
        uploads: {
          ...state.uploads,
          [action.key]: {
            ...upload,
            state: action.state,
            bytesDone: action.state === "done" ? upload.bytes : upload.bytesDone,
            error: action.state === "failed" ? action.error ?? "Upload failed" : null,
          },
        },
      });
    }
    case "upload/pause": {
      const uploads = Object.fromEntries(
        Object.entries(state.uploads).map(([key, upload]) => [
          key,
          upload.state === "uploading" ? { ...upload, state: "paused" as const } : upload,
        ]),
      );
      return withPhase({ ...state, paused: true, uploads });
    }
    case "upload/resume": {
      const uploads = Object.fromEntries(
        Object.entries(state.uploads).map(([key, upload]) => [
          key,
          upload.state === "paused" || upload.state === "failed" ? { ...upload, state: "queued" as const, error: null } : upload,
        ]),
      );
      return withPhase({ ...state, paused: false, uploads });
    }
    case "unlock/start":
      return withPhase({ ...state, unlock: { status: "checking", error: null } });
    case "unlock/ok":
      return withPhase({ ...state, unlock: { status: "unlocked", error: null } });
    case "unlock/wrong":
      return withPhase({ ...state, unlock: { status: "wrong", error: null } });
    case "unlock/error":
      return withPhase({ ...state, unlock: { status: "needed", error: action.message } });
    case "server/status": {
      const status = action.status;
      const needsUnlock = status.preview?.blockers.some(
        (b) => b.code === "passphrase_required" || b.code === "wrong_passphrase",
      );
      let unlock =
        needsUnlock && state.unlock.status !== "unlocked" && state.unlock.status !== "checking"
          ? { status: status.preview?.blockers.some((b) => b.code === "wrong_passphrase") ? ("wrong" as const) : ("needed" as const), error: null }
          : state.unlock;
      // The runtime holds no passphrase for this import (a restart forgot it,
      // or none was entered on this page): ask for it, whatever this page thought.
      if (status.errorCode === "passphrase_required" && (unlock.status === "none" || unlock.status === "unlocked")) {
        unlock = { status: "needed", error: null };
      }
      const encryptedPull = state.source === "pull" && state.pull?.encrypted && state.unlock.status === "none";
      const keepGoLiveTicked = state.goLive.status === "done" && status.importId === state.importId;
      const nextServer = keepGoLiveTicked
        ? {
            ...status,
            checklist: status.checklist.map((item) => (item.kind === "goLive" ? { ...item, done: true } : item)),
          }
        : status;
      const backFromGoLiveRestart = state.goLive.restarting && state.connectionLost;
      return withPhase({
        ...state,
        server: nextServer,
        source: status.source ?? state.source,
        importId: status.importId,
        connectionLost: status.phase === "done" ? false : state.connectionLost,
        goLive: backFromGoLiveRestart ? { ...state.goLive, restarting: false } : state.goLive,
        unlock: encryptedPull ? { status: "needed", error: null } : unlock,
      });
    }
    case "server/lost":
      return withPhase({ ...state, connectionLost: true });
    case "server/back":
      return withPhase({
        ...state,
        connectionLost: false,
        goLive: state.goLive.restarting ? { ...state.goLive, restarting: false } : state.goLive,
      });
    case "pull/checking":
      return withPhase({
        ...state,
        source: "pull",
        pull: { state: "checking", refusal: null, refusalDetail: null, summary: null, encrypted: false, sourceHost: null, parts: [] },
      });
    case "pull/started":
      return withPhase({
        ...state,
        source: "pull",
        importId: action.importId,
        // The code is claimed; no part moves until the operator confirms.
        pull: {
          state: "awaitingConfirmation",
          refusal: null,
          refusalDetail: null,
          summary: action.summary,
          encrypted: action.encrypted,
          sourceHost: action.sourceHost,
          parts: [],
        },
        unlock: action.encrypted ? { status: "needed", error: null } : state.unlock,
      });
    case "pull/confirmed":
      // `backup.pull.confirm` answered: the parts start moving.
      return state.pull ? withPhase({ ...state, pull: { ...state.pull, state: "waitingForParts" } }) : state;
    case "pull/status": {
      const base: PullFacts = state.pull ?? {
        state: "claiming",
        refusal: null,
        refusalDetail: null,
        summary: null,
        encrypted: false,
        sourceHost: null,
        parts: [],
      };
      return withPhase({
        ...state,
        source: "pull",
        importId: action.status.importId,
        pull: {
          ...base,
          state: action.status.state,
          refusal: action.status.refusal,
          refusalDetail: action.status.refusalDetail,
          parts: action.status.parts,
        },
      });
    }
    case "pull/refused":
      return withPhase({
        ...state,
        source: "pull",
        pull: {
          ...(state.pull ?? { state: "refused", summary: null, encrypted: false, sourceHost: null, parts: [] }),
          state: "refused",
          refusal: action.refusal,
          refusalDetail: action.detail ?? null,
        },
      });
    case "merge/open":
      return withPhase({ ...state, intent: "chosen" });
    case "golive/start":
      return { ...state, goLive: { status: "working", enabled: [], failed: [], restarting: false } };
    case "golive/done": {
      const server = state.server
        ? {
            ...state.server,
            checklist: state.server.checklist.map((item) => (item.kind === "goLive" ? { ...item, done: true } : item)),
          }
        : state.server;
      return withPhase({
        ...state,
        server,
        goLive: { status: "done", enabled: action.enabled, failed: action.failed, restarting: action.restarting },
      });
    }
    case "golive/failed":
      return { ...state, goLive: { status: "idle", enabled: [], failed: [], restarting: false }, error: null };
    case "failed":
      return withPhase({ ...state, error: action.message });
    case "reset":
      return initialRestoreState(state.intent);
  }
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

function partList(numbers: number[]): string {
  if (numbers.length === 0) return "";
  if (numbers.length === 1) return `part ${numbers[0]}`;
  return `parts ${numbers.slice(0, -1).join(", ")} and ${numbers[numbers.length - 1]}`;
}

/** What the polite live region says for each phase: short, and only what changed. */
export function announcement(state: RestoreState): string {
  switch (state.phase) {
    case "idle":
      return "";
    case "draggingOver":
      return "Drop the backup files to add them.";
    case "reading":
      return "Reading the files.";
    case "wrongFile":
      return "That file isn't part of an Arc backup.";
    case "duplicate":
      return "That part is already here.";
    case "twoBackups":
      return "These files come from two different backups. Choose one.";
    case "missingPart":
      return `Still needed: ${partList(missingPartNumbers(state))}.`;
    case "damagedPart":
      return `${PREVIEW_BLOCKER_WORDS.integrity} Then drop it here.`;
    case "uploading": {
      const done = Object.values(state.uploads).filter((u) => u.state === "done").length;
      const total = Object.keys(state.uploads).length;
      if (state.paused) return "Upload paused.";
      if (Object.values(state.uploads).some((u) => u.state === "failed")) return "An upload stopped. Resume to try again.";
      return `Uploading: ${done} of ${total} files sent.`;
    }
    case "pullChecking":
      return "Checking the code.";
    case "pullRefused":
    case "pullOwnCode":
    case "pullUnreachable":
    case "pullNoPublicAddress":
    case "pullPartTooLarge":
      return state.pull?.refusal ? describeMoveRefusal(state.pull.refusal, state.pull.refusalDetail) : "";
    case "pullSummary":
      return "The backup was found. Check it, then start the pull.";
    case "pulling":
      return "Pulling the backup. You can close this page.";
    case "passphraseNeeded":
      return state.unlock.status === "wrong" ? "That passphrase is wrong." : "This backup is encrypted. Enter its passphrase.";
    case "wontFit":
      return PREVIEW_BLOCKER_WORDS.wont_fit;
    case "tooNew":
      return PREVIEW_BLOCKER_WORDS.too_new;
    case "tooOld":
      return PREVIEW_BLOCKER_WORDS.too_old;
    case "instanceInUse":
      return PREVIEW_BLOCKER_WORDS.not_fresh;
    case "unrestorable":
      return UNRESTORABLE_BACKUP_WORDS;
    case "checking":
      return "Checking the backup.";
    case "checkFailed":
      return "The backup couldn't be checked.";
    case "preview":
      return "Ready to restore.";
    case "merge":
      return "Choose the items to import.";
    case "restoring":
      return "Restoring.";
    case "restarting":
      return "Arc is restarting once. This page reconnects by itself.";
    case "done":
      return "Restore finished.";
    case "failed":
      return "The restore stopped.";
  }
}

const ENTITY_WORDS: Record<string, [singular: string, plural: string]> = {
  agent: ["agent", "agents"],
  skill: ["shared skill", "shared skills"],
  projectSkill: ["project skill", "project skills"],
  systemNote: ["system note", "system notes"],
  workspace: ["workspace", "workspaces"],
  job: ["job", "jobs"],
  flow: ["flow", "flows"],
  flowProvider: ["flow provider", "flow providers"],
  memorySystem: ["Memory Space", "Memory Spaces"],
  scheduledTask: ["scheduled task", "scheduled tasks"],
  contactList: ["contact list", "contact lists"],
  chat: ["chat", "chats"],
  projects: ["project", "projects"],
  instance: ["instance setting", "instance settings"],
};

/** "shared skill", "chat": one item of a type, as the page names it. */
export function entityNoun(type: string): string {
  return (ENTITY_WORDS[type] ?? [type, type])[0];
}

/** "12 chats", "1 agent": a count with its noun. */
export function countedEntities(type: string, count: number): string {
  const [singular, plural] = ENTITY_WORDS[type] ?? [type, type];
  return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

/** "Studio", "Studio and Clients", "Studio, Clients and Lab". */
export function joinWords(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

const MAX_LEFT_OUT_SHOWN = 5;

function cappedNames(names: readonly string[], total: number): string {
  if (total > MAX_LEFT_OUT_SHOWN) {
    const shown = names.slice(0, MAX_LEFT_OUT_SHOWN);
    const more = total - shown.length;
    return `${shown.join(", ")} and ${more.toLocaleString()} more`;
  }
  return joinWords([...names]);
}

const OWN_ITEM_LABELS: ReadonlySet<string> = new Set([
  "Engram",
  "its workspace",
  "Engram's workspace",
  "an agent",
  "a workspace",
  "a Memory Space",
  "a contact list",
  "a job",
  "a flow",
  "a flow provider",
  "a scheduled task",
  "a shared skill",
  "a project skill",
  "a skill note",
  "a chat",
  "an untitled chat",
  "an item",
]);

function formatBackupItemLabel(name: string): string {
  return OWN_ITEM_LABELS.has(name) ? name : quoteBackupName(name);
}

function formatNameGroupLine(
  group: RestoreItemNameGroup | undefined,
  singularLead: string,
  pluralLead: string,
  singularTail = "",
  pluralTail = singularTail,
): string | null {
  if (!group) return null;
  const total = Math.max(group.total, group.names.length);
  if (total === 0 || group.names.length === 0) return null;
  const lead = total === 1 ? singularLead : pluralLead;
  const tail = total === 1 ? singularTail : pluralTail;
  const names = group.names.map(formatBackupItemLabel);
  return `${lead} ${cappedNames(names, total)}.${tail}`;
}

function formatOtherGroupLine(group: RestoreUnrestoredGroup): string | null {
  const total = Math.max(group.total, group.items.length);
  if (total === 0 || group.items.length === 0) return null;
  const labels = group.items.map((item) => {
    const label = formatBackupItemLabel(item.name);
    const reason = item.problem ? wordsFor(PREVIEW_ITEM_PROBLEM_WORDS, item.problem) : null;
    return reason ? `${label} (${reason})` : label;
  });
  return `Not restored: ${cappedNames(labels, total)}.`;
}

/**
 * The lines below the count on a finished full restore, naming every item that
 * did not come in, grouped by why in fixed order: Engram, other items kept as
 * they are here, colliding chats still in the backup, missing-dependency skips,
 * and anything else (with the preview's reason when there is one). Empty when
 * every item in the backup was restored.
 */
export function formatNotRestoredLines(notRestored: FullRestoreLeftOut | undefined): string[] {
  if (!notRestored) return [];
  const lines: string[] = [];
  const engram = formatNameGroupLine(
    notRestored.engram,
    "Left as it is here:",
    "Left as they are here:",
    " Every Arc keeps its own.",
  );
  if (engram) lines.push(engram);
  const alreadyHere = formatNameGroupLine(
    notRestored.alreadyHere,
    "Kept as it is here, not replaced by the backup's:",
    "Kept as they are here, not replaced by the backup's:",
  );
  if (alreadyHere) lines.push(alreadyHere);
  const collidingChats = formatNameGroupLine(
    notRestored.collidingChats,
    "Not restored, because this Arc already has a chat in its place:",
    "Not restored, because this Arc already has chats in their place:",
    " It is still in the backup.",
    " They are still in the backup.",
  );
  if (collidingChats) lines.push(collidingChats);
  const missingDep = formatNameGroupLine(
    notRestored.missingDep,
    "Not restored, because something it needs is missing:",
    "Not restored, because something they need is missing:",
  );
  if (missingDep) lines.push(missingDep);
  const other = formatOtherGroupLine(notRestored.other);
  if (other) lines.push(other);
  return lines;
}

/**
 * True when the restore still holds things down that Go live releases: a
 * hold not yet released, on a restore that finished, whole or with steps to
 * look at. Such a restore cannot be started over until it goes live: the
 * runtime refuses to cancel it, because nothing else would ever release it.
 */
export function holdAwaitingGoLive(state: RestoreState): boolean {
  const server = state.server;
  if (!server?.hold || server.hold.releasedAt || server.hold.items.length === 0 || state.goLive.status === "done") {
    return false;
  }
  return server.status === "applied" || server.status === "needs_attention";
}

/** One group of the built-in items a full restore replaces: its heading and the items, by name. */
export interface ReplacedBuiltInLine {
  group: keyof ReplacedBuiltIns;
  heading: string;
  words: string;
}

/**
 * The built-in items a full restore replaces, one line per group in the
 * review's order: "Agents: Main and General, with their settings and files".
 * Nothing when it replaces none, or for a merge.
 */
export function describeReplacedBuiltIns(replaces: ReplacedBuiltIns | null | undefined): ReplacedBuiltInLine[] {
  if (!replaces) return [];
  return (Object.keys(REPLACED_BUILT_IN_WORDS) as Array<keyof ReplacedBuiltIns>).flatMap((group) => {
    const names = replaces[group] ?? [];
    if (names.length === 0) return [];
    const { heading, words } = REPLACED_BUILT_IN_WORDS[group];
    return [{ group, heading, words: words(joinWords(names), names.length) }];
  });
}

/** One group of what made an instance "in use": its heading and what was found, counted. */
export interface FreshFindingLine {
  group: FreshFindingGroup;
  heading: string;
  words: string;
}

/** What one finding says, counted, and its group: each kind of item or store by its own name. */
function describeFinding(finding: FreshCheckFinding): { group: FreshFindingGroup; words: string } {
  if (finding.area.kind === "entity") {
    return { group: "work", words: countedEntities(finding.area.entityType, finding.count) };
  }
  const known = Object.prototype.hasOwnProperty.call(FRESH_STORE_WORDS, finding.area.store)
    ? FRESH_STORE_WORDS[finding.area.store]
    : null;
  // A finding kept on an import previewed before the stores were named.
  const words = known ?? {
    one: "other setting a full restore would replace",
    many: "other settings a full restore would replace",
    group: "history" as const,
  };
  return { group: words.group, words: `${finding.count.toLocaleString()} ${finding.count === 1 ? words.one : words.many}` };
}

/** What made an instance "in use", from the fresh check: each kind named plainly, grouped, groups in a fixed order. */
export function describeFreshFindings(fresh: FreshCheckResult | null): FreshFindingLine[] {
  if (!fresh || !("findings" in fresh)) return [];
  const byGroup = new Map<FreshFindingGroup, string[]>();
  for (const finding of fresh.findings) {
    const { group, words } = describeFinding(finding);
    byGroup.set(group, [...(byGroup.get(group) ?? []), words]);
  }
  return (Object.keys(FRESH_FINDING_GROUP_WORDS) as FreshFindingGroup[]).flatMap((group) => {
    const words = byGroup.get(group);
    return words ? [{ group, heading: FRESH_FINDING_GROUP_WORDS[group], words: joinWords(words) }] : [];
  });
}
