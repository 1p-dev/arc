// Pure one-line progress formatting and text scrubbing for backup exports and
// imports. Wording and decimal byte units match the Backups page
// (`ui/src/gateway/backupWords.ts`, `ui/src/lib/bytes.ts`), so what an agent
// reports matches what the operator sees on the page.

import { escapeRegExp } from "../utils.js";
import {
  MOVE_CODE_PREFIXES,
  type ExportPhase,
  type FullRestoreLeftOut,
  type ImportPhase,
  type ImportStatusErrorCode,
  type ImportStatusV7,
  type MoveRefusal,
  type PreviewBlocker,
  type PreviewBlockerCode,
  type PreviewItemProblemCode,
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

/** Longest archive-supplied name shown inline before it is cut with an ellipsis. */
export const BACKUP_NAME_LIMIT = 40;

function codePointsOf(text: string): string[] {
  const points: string[] = [];
  for (const point of text) {
    points.push(point);
  }
  return points;
}

/**
 * Cleans a name someone else chose (a backup's item name, chat title or
 * fallback id) so it cannot read as markdown, a link, a quote boundary or a
 * leaked credential: NFKC, move/file tokens scrubbed, control/format/bidi and
 * line separators replaced with spaces, markdown/link syntax and quote
 * characters removed, URLs removed, whitespace collapsed and length capped.
 */
export function cleanBackupName(name: string): string {
  // Preserve a single trailing ellipsis across NFKC (which otherwise expands
  // `\u2026` to `...` and turns an already-capped 40-char name into `.…`).
  const trimmed = name.trimEnd();
  const trailingEllipsis = trimmed.endsWith("\u2026");
  const source = trailingEllipsis ? trimmed.slice(0, -1) : name;
  const plain = scrubBackupStatusText(source.normalize("NFKC"))
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[*_`[\]()<>#|~\\!"'\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F\u00AB\u00BB\u2039\u203A]/gu, "")
    // After markdown is gone, so "ht*tp://" cannot become a link once "*" is dropped.
    .replace(/https?:\/\/\S*|www\.\S*/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const points = codePointsOf(plain);
  if (points.length > BACKUP_NAME_LIMIT) {
    return `${points
      .slice(0, BACKUP_NAME_LIMIT - 1)
      .join("")
      .trimEnd()}\u2026`;
  }
  if (trailingEllipsis && points.length > 0) {
    const stem =
      points.length >= BACKUP_NAME_LIMIT
        ? points
            .slice(0, BACKUP_NAME_LIMIT - 1)
            .join("")
            .trimEnd()
        : plain;
    return `${stem}\u2026`;
  }
  return plain;
}

/** Wraps a cleaned archive-supplied name in curly quotation marks (“ ”). */
export function quoteBackupName(name: string): string {
  return `\u201C${cleanBackupName(name) || "unnamed"}\u201D`;
}

const GO_LIVE_QUOTED_ITEM =
  /^(scheduled task|flow|webhook|plugin|hook|A2A pairing|channel)\s+\u201C([^\u201D]*)\u201D:\s*(.*)$/;
const GO_LIVE_ITEM_PREFIX = /^(scheduled task|flow|webhook|plugin|hook|A2A pairing|channel)\s+/;
const GO_LIVE_OWN_GROUP_PREFIX = /^(channels|phone lines|hooks|hosted apps|tidying up|restart):\s*(.*)$/;

function cleanGoLiveReason(reason: string): string {
  return scrubBackupStatusText(reason.normalize("NFKC"))
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[*_`[\]()<>#|~\\]/gu, "")
    .replace(/https?:\/\/\S*|www\.\S*/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Ensures any Go live failure string keeps archive-supplied item names (and
 * fallback ids) cleaned and wrapped in “ ”, both on the page and in notices.
 */
export function formatGoLiveFailure(entry: string): string {
  const normalized = entry.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  const alreadyQuoted = GO_LIVE_QUOTED_ITEM.exec(normalized);
  if (alreadyQuoted) {
    const [, kind, rawName, rawReason] = alreadyQuoted;
    const reason = cleanGoLiveReason(rawReason);
    return reason ? `${kind} ${quoteBackupName(rawName)}: ${reason}` : `${kind} ${quoteBackupName(rawName)}`;
  }
  const ownGroup = GO_LIVE_OWN_GROUP_PREFIX.exec(normalized);
  if (ownGroup) {
    const [, label, rawReason] = ownGroup;
    const reason = cleanGoLiveReason(rawReason);
    return reason ? `${label}: ${reason}` : label;
  }
  const itemPrefix = GO_LIVE_ITEM_PREFIX.exec(normalized);
  if (itemPrefix) {
    const kind = itemPrefix[1];
    const rest = normalized.slice(itemPrefix[0].length);
    const sep = rest.indexOf(": ");
    const colon = sep >= 0 ? sep : rest.indexOf(":");
    if (colon >= 0) {
      const rawName = rest.slice(0, colon);
      const rawReason = rest.slice(colon + 1);
      const reason = cleanGoLiveReason(rawReason);
      return reason ? `${kind} ${quoteBackupName(rawName)}: ${reason}` : `${kind} ${quoteBackupName(rawName)}`;
    }
    return `${kind} ${quoteBackupName(rest)}`;
  }
  return quoteBackupName(normalized);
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
  too_new: "This backup is from a newer version of Arc. Update this instance first.",
  too_old: "This backup is too old for this version of Arc.",
  not_fresh: "A full restore needs a new, empty instance.",
  wont_fit: "This backup won't fit on this instance.",
  check_failed: "Arc could not check that this instance can take this backup. Try again in a moment.",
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
  too_new: "This backup is from a newer version of Arc. Update this instance first.",
};

/** Plain words for each preview item problem, matching `ui/src/gateway/backupWords.ts`. */
export const PREVIEW_ITEM_PROBLEM_WORDS: Record<PreviewItemProblemCode, string> = {
  missing_file: "its file isn't in the backup",
  checksum_mismatch: "its file was changed after the backup was made",
  too_large: "its file is larger than a restore can read",
  unsafe_path: "it points outside the backup",
};

const INSTANCE_UNRESTORABLE_WORDS =
  "This backup asks to change parts of Arc that a restore never touches, so it can't be restored whole.";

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

/** Exact number of non-instance items a full restore did not restore across every group. */
export function countFullRestoreLeftOut(leftOut: FullRestoreLeftOut | null | undefined): number {
  if (!leftOut) {
    return 0;
  }
  return (
    leftOut.engram.total +
    (leftOut.collidingChats?.total ?? 0) +
    leftOut.alreadyHere.total +
    leftOut.missingDep.total +
    leftOut.other.total
  );
}
