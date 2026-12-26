// What the two move panels say, worked out from the runtime's answers. Pure:
// no fetches, no timers, so every state has a test. Refusals are worded by the
// one table in `@/gateway/backupWords`; this file words only the states a
// move goes through.

import {
  MOVE_CODE_MAX_LENGTH,
  MOVE_CODE_PREFIXES,
  type ImportPartStatus,
  type MovePartState,
  type MoveSourceState,
  type MoveStatusResponse,
} from "@/gateway/backupApi";
import { describeMoveRefusal } from "@/gateway/backupWords";
import { formatDecimalBytes } from "@/lib/bytes";

/** True when the pasted text has the shape of a move code; the runtime still decides whether it works. */
export function looksLikeMoveCode(text: string): boolean {
  const trimmed = text.trim();
  const prefix = MOVE_CODE_PREFIXES.find((candidate) => trimmed.startsWith(candidate));
  return (
    prefix !== undefined &&
    trimmed.length > prefix.length + 40 &&
    trimmed.length <= MOVE_CODE_MAX_LENGTH &&
    /^[A-Za-z0-9_-]+$/.test(trimmed.slice(prefix.length))
  );
}

/** States in which the old instance is still preparing, waiting or sending: the panel keeps asking. */
const LIVE_STATES: ReadonlySet<MoveSourceState> = new Set(["preparing", "waiting", "sending"]);

export function moveIsLive(status: Pick<MoveStatusResponse, "state"> | null): boolean {
  return status === null || LIVE_STATES.has(status.state);
}

/** A clock time for "use it by", in the viewer's own format. */
export function formatClock(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export type MoveTone = "info" | "progress" | "done" | "error";

/** The one line that says where a move is, from the old instance's side. */
export function moveHeadline(status: MoveStatusResponse): { tone: MoveTone; text: string } {
  const total = status.partsTotal;
  switch (status.state) {
    case "preparing":
      return {
        tone: "progress",
        text: "Preparing the backup. The new instance can already use the code.",
      };
    case "waiting":
      // The claimer names itself; nothing here can check that, so the words say so.
      return status.claimedBy
        ? {
            tone: "progress",
            text: `${status.claimedBy.label ? `An instance that says it is ${status.claimedBy.label} has` : "An instance has"} the code. Waiting for it to start. If that isn't your new instance, revoke the code.`,
          }
        : {
            tone: "info",
            text: `Waiting for the new instance. Paste the code there by ${formatClock(status.expiresAt)}.`,
          };
    case "sending": {
      const current =
        status.parts.find((part) => part.state !== "confirmed")?.partNumber ??
        status.partsConfirmed;
      return {
        tone: "progress",
        text: total ? `Sending part ${current} of ${total}` : `Sending part ${current}`,
      };
    }
    case "done":
      return {
        tone: "done",
        text: `Moved: all ${status.partsConfirmed} ${status.partsConfirmed === 1 ? "part" : "parts"} confirmed. If the backup has a passphrase or unlock code, make sure you have it outside this Arc. Then stop this Arc, before you restore on the new one.`,
      };
    case "expired":
      return {
        tone: "error",
        text: status.claimedBy
          ? "The move ran out of time before every part arrived. Get a new code."
          : "The code expired before the new instance used it. Get a new code.",
      };
    case "revoked":
      return { tone: "error", text: "You revoked this code. Get a new code to move again." };
    case "failed":
      return {
        tone: "error",
        text: status.refusal
          ? describeMoveRefusal(status.refusal, status.refusalDetail)
          : "The move stopped. Get a new code to try again, or download the backup instead.",
      };
  }
}

/** A part's state in a word or two, from the old instance's side. */
export const MOVE_PART_WORDS: Record<MovePartState, string> = {
  waiting: "Waiting",
  sending: "Sending",
  confirmed: "Moved",
  failed: "Sending again",
};

/** Parts and bytes of a pull so far, for "Pulling part 3 of 9 · 1.20 GB of 4.30 GB downloaded". */
export function pullProgress(parts: ImportPartStatus[]): {
  received: number;
  total: number;
  bytesDone: number;
  bytes: number;
  percent: number;
  line: string;
} {
  const received = parts.filter(
    (part) => part.state === "received" || part.state === "verified" || part.state === "consumed",
  ).length;
  const total = parts.length;
  const bytes = parts.reduce((sum, part) => sum + (part.bytes ?? 0), 0);
  const bytesDone = parts.reduce(
    (sum, part) => sum + Math.min(part.bytesDone, part.bytes ?? part.bytesDone),
    0,
  );
  const percent =
    bytes > 0
      ? Math.min(100, Math.round((bytesDone / bytes) * 100))
      : total > 0
        ? Math.round((received / total) * 100)
        : 0;
  const current = Math.min(total, received + 1);
  const line =
    total === 0
      ? "Waiting for the first part from the old instance."
      : received === total
        ? `All ${total} ${total === 1 ? "part" : "parts"} here so far · ${formatDecimalBytes(bytesDone)} downloaded`
        : `Pulling part ${current} of ${total} · ${formatDecimalBytes(bytesDone)} of ${formatDecimalBytes(bytes)} downloaded`;
  return { received, total, bytesDone, bytes, percent, line };
}
