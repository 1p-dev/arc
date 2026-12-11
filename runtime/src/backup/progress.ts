// Pure one-line progress formatting and text scrubbing for backup exports and
// imports. Wording and decimal byte units match the Backups page
// (`ui/src/gateway/backupWords.ts`, `ui/src/lib/bytes.ts`), so what an agent
// reports matches what the operator sees on the page.

import { escapeRegExp } from "../utils.js";
import {
  MOVE_CODE_PREFIXES,
  type ExportPhase,
  type ImportPhase,
  type ImportStatusErrorCode,
  type ImportStatusV7,
  type MoveRefusal,
  type PreviewBlocker,
  type PreviewBlockerCode,
  type PullState,
} from "./full-contracts.js";
import { SECRET_SENTINEL } from "./redact.js";
import type { ExportStatus } from "./registry.js";

/** A move code under any prefix it is read under: one from an older instance carries a live secret too. */
const MOVE_CODE_RE = new RegExp(`(?:${MOVE_CODE_PREFIXES.map(escapeRegExp).join("|")})[A-Za-z0-9_-]*`, "g");
const FILE_TOKEN_RE = /\/__files__\/[^\s"'<>]+/g;

/** Replaces a move code or a tokened download path inside free text. */
export function scrubBackupStatusText(text: string): string {
  return text.replace(MOVE_CODE_RE, SECRET_SENTINEL).replace(FILE_TOKEN_RE, `/__files__/${SECRET_SENTINEL}`);
}

/** Decimal byte sizes matching the Backups page (`ui/src/lib/bytes.ts`). */
export function formatDecimalBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1e3) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1e6) {
    return `${(bytes / 1e3).toFixed(1)} kB`;
  }
  if (bytes < 1e9) {
    return `${(bytes / 1e6).toFixed(1)} MB`;
  }
  if (bytes < 1e12) {
    return `${(bytes / 1e9).toFixed(2)} GB`;
  }
  return `${(bytes / 1e12).toFixed(2)} TB`;
}

/** True when an export has reached a terminal state and will change no more. */
export function isExportEnded(status: ExportStatus): boolean {
  return status === "ready" || status === "failed" || status === "expired";
}

/** True when an import has reached a terminal state and will change no more. */
export function isImportEnded(status: ImportStatusV7): boolean {
  return status === "applied" || status === "failed" || status === "needs_attention" || status === "cancelled";
}

/** Plain words for every preview blocker code, matching `ui/src/gateway/backupWords.ts`. */
export const PREVIEW_BLOCKER_WORDS: Record<PreviewBlockerCode, string> = {
  missing_parts: "Some parts of the backup are missing.",
  foreign_part: "A part comes from a different backup.",
  integrity: "A part is damaged. Download it again.",
  passphrase_required: "This backup is encrypted. Enter its passphrase.",
  wrong_passphrase: "That passphrase is wrong.",
  too_new: "This backup is from a newer version of Player One. Update this instance first.",
  too_old: "This backup is too old for this version of Player One.",
  not_fresh: "A full restore needs a new, empty instance.",
  wont_fit: "This backup won't fit on this instance.",
  check_failed: "Player One could not check that this instance can take this backup. Try again in a moment.",
};

/** Plain words for every move/pull refusal code, matching `ui/src/gateway/backupWords.ts`. */
export const MOVE_REFUSAL_WORDS: Record<MoveRefusal, string> = {
  invalid_code: "That isn't a working move code. Ask for a new code on the old instance.",
  expired: "That code has expired. Ask for a new code on the old instance.",
  revoked: "That code was revoked. Ask for a new code on the old instance.",
  already_claimed: "That code has already been used. Ask for a new code on the old instance.",
  own_code: "That code is from this instance. Paste it on the new instance instead.",
  unreachable: "Can't reach the old instance. Check it is running and online, then try again.",
  no_public_address:
    "The old instance has no public address, so it can't send a move. Download the backup there instead.",
  part_too_large: "Part of this backup is too large to move. Download the backup instead.",
  too_new: "This backup is from a newer version of Player One. Update this instance first.",
};

const INSTANCE_UNRESTORABLE_WORDS =
  "This backup asks to change parts of Player One that a restore never touches, so it can't be restored whole.";

const BLOCKER_PRIORITY: readonly PreviewBlockerCode[] = [
  "foreign_part",
  "missing_parts",
  "integrity",
  "passphrase_required",
  "wrong_passphrase",
  "too_new",
  "too_old",
  "wont_fit",
  "not_fresh",
  "check_failed",
];

/** Plain-word summary of what currently blocks an import, or null when nothing blocks it. */
export function importBlockerWords(input: {
  blockers: readonly PreviewBlocker[];
  errorCode: ImportStatusErrorCode | null;
  pullRefusal: MoveRefusal | null;
  mergeStillPossible: boolean;
}): string | null {
  if (input.errorCode === "passphrase_required") {
    return PREVIEW_BLOCKER_WORDS.passphrase_required;
  }
  if (input.pullRefusal) {
    return MOVE_REFUSAL_WORDS[input.pullRefusal];
  }
  if (input.blockers.length === 0) {
    return null;
  }
  const chosen =
    BLOCKER_PRIORITY.map((code) => input.blockers.find((blocker) => blocker.code === code)).find(Boolean) ??
    input.blockers[0];
  let words =
    chosen.code === "integrity" && chosen.detail?.instanceOnly === true
      ? INSTANCE_UNRESTORABLE_WORDS
      : PREVIEW_BLOCKER_WORDS[chosen.code];
  if (input.mergeStillPossible) {
    words = words.endsWith(".") ? `${words.slice(0, -1)} (merge still works).` : `${words} (merge still works).`;
  }
  return words;
}

export interface ExportProgressInput {
  status: ExportStatus;
  phase: ExportPhase;
  partsReady: number;
  partsTotal: number | null;
  bytes: number | null;
  entitiesDone?: number;
  entitiesTotal?: number;
  error?: string | null;
}

/** One-line progress for a backup export: phase, parts n of m, bytes, and any error. */
export function formatExportProgressLine(input: ExportProgressInput): string {
  let phaseLabel: string;
  if (input.status === "expired") {
    phaseLabel = "expired";
  } else if (input.status === "failed" || input.phase === "failed") {
    phaseLabel = "failed";
  } else if (input.phase === "packing" && input.entitiesTotal && input.entitiesTotal > 0) {
    phaseLabel = `packing (${input.entitiesDone ?? 0}/${input.entitiesTotal} items)`;
  } else {
    phaseLabel = input.phase;
  }
  const parts = `parts ${input.partsReady} of ${input.partsTotal ?? "?"}`;
  const bytes = formatDecimalBytes(input.bytes ?? 0);
  const error = input.status === "failed" && input.error ? `; ${scrubBackupStatusText(input.error).trim()}` : "";
  return `${phaseLabel} — ${parts}, ${bytes}${error}`;
}

export interface ImportProgressInput {
  status: ImportStatusV7;
  phase: ImportPhase;
  partsReceived: number;
  partsTotal: number | null;
  bytes: number | null;
  entitiesDone?: number;
  entitiesTotal?: number;
  blockers: readonly PreviewBlocker[];
  errorCode: ImportStatusErrorCode | null;
  pullState: PullState | null;
  pullRefusal: MoveRefusal | null;
  mergeStillPossible: boolean;
  error?: string | null;
  appliedCount?: number | null;
  skippedCount?: number | null;
}

/** One-line progress for an import: phase, parts n of m, bytes, and the blocker or error in words. */
export function formatImportProgressLine(input: ImportProgressInput): string {
  const parts = `parts ${input.partsReceived} of ${input.partsTotal ?? "?"}`;
  const bytes = formatDecimalBytes(input.bytes ?? 0);
  if (input.status === "applied") {
    const counts =
      typeof input.appliedCount === "number" && typeof input.skippedCount === "number"
        ? ` (${input.appliedCount} applied, ${input.skippedCount} skipped)`
        : "";
    return `applied${counts} — ${parts}, ${bytes}`;
  }
  if (input.status === "cancelled") {
    return `cancelled — ${parts}, ${bytes}`;
  }
  if (input.status === "awaiting_restart" || input.phase === "restarting") {
    return `restarting — ${parts}, ${bytes}`;
  }
  if (input.status === "applying" || input.phase === "applying") {
    const phaseLabel =
      input.entitiesTotal && input.entitiesTotal > 0
        ? `applying (${input.entitiesDone ?? 0}/${input.entitiesTotal} items)`
        : "applying";
    return `${phaseLabel} — ${parts}, ${bytes}`;
  }
  if (input.status === "failed" || input.status === "needs_attention") {
    const phaseLabel = input.status === "failed" ? "failed" : "needs attention";
    if (input.pullRefusal) {
      return `${phaseLabel} — ${parts}, ${bytes}; blocked: ${scrubBackupStatusText(MOVE_REFUSAL_WORDS[input.pullRefusal])}`;
    }
    const detail = input.error?.trim() ? `; ${scrubBackupStatusText(input.error).trim()}` : "";
    if (detail) {
      return `${phaseLabel} — ${parts}, ${bytes}${detail}`;
    }
    const realBlockers = input.blockers.filter((blocker) => blocker.detail?.instanceOnly !== true);
    const blocker = importBlockerWords({
      blockers: realBlockers,
      errorCode: input.errorCode,
      pullRefusal: null,
      mergeStillPossible: false,
    });
    if (blocker) {
      return `${phaseLabel} — ${parts}, ${bytes}; blocked: ${scrubBackupStatusText(blocker)}`;
    }
    return `${phaseLabel} — ${parts}, ${bytes}`;
  }
  let phaseLabel: string;
  if (input.status === "previewed") {
    phaseLabel = "previewed";
  } else if (input.pullState && input.pullState !== "pulled") {
    phaseLabel = `pulling (${input.pullState})`;
  } else {
    phaseLabel = input.phase;
  }
  const showError = input.status === "staged" || input.status === "uploading" || input.status === "previewed";
  const detail = showError && input.error?.trim() ? `; ${scrubBackupStatusText(input.error).trim()}` : "";
  if (detail) {
    return `${phaseLabel} — ${parts}, ${bytes}${detail}`;
  }
  const blocker = importBlockerWords({
    blockers: input.blockers,
    errorCode: input.errorCode,
    pullRefusal: input.pullRefusal,
    mergeStillPossible: input.mergeStillPossible,
  });
  if (blocker) {
    return `${phaseLabel} — ${parts}, ${bytes}; blocked: ${scrubBackupStatusText(blocker)}`;
  }
  return `${phaseLabel} — ${parts}, ${bytes}`;
}
