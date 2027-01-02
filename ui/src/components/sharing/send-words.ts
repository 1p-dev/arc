/**
 * What the sends list and the send dialog say, worked out with no drawing:
 * an outcome, a state, the copy's sync state, what a send was built on, and a
 * send's diff as lines. Every word comes from an enum or a hash comparison the
 * runtime made (D17), never from text a peer sent.
 */

import { formatAge } from "@/components/session-helpers";
import { shareRefusalSentence } from "@/lib/sharing-vocabulary";
import type { ShareCopyState, ShareHunk, ShareSendOutcome, ShareSendView } from "./share-sends-types";

/** The most diff lines the list draws for one send. */
export const SEND_DIFF_MAX_LINES = 2000;

export function sendOutcomeWords(outcome: ShareSendOutcome): string {
  switch (outcome.outcome) {
    case "taken_up":
      return "taken in";
    case "waiting":
      return "waiting for them";
    case "unconfirmed":
    case "unreachable":
      return "not reached yet; tried again later";
    case "refused":
      return `refused: ${shareRefusalSentence(outcome.reason)}`;
    default:
      return "sent";
  }
}

/** A send's state in words; an unknown state has none. */
export function sendStateWords(send: ShareSendView): string | null {
  switch (send.state) {
    case "sent":
      return "Sent";
    case "fetched":
      return send.requester?.name ? `Sent when ${send.requester.name}'s agent fetched it` : "Sent when it was fetched";
    case "announced":
      return "Announced";
    case "fetching":
      return "Arriving";
    case "arrived":
      return "Arrived";
    case "failed":
      return "Did not arrive";
    case "expired":
      return "Expired before it arrived";
    case "refused":
      return "Refused";
    default:
      return null;
  }
}

/**
 * This copy's state against what was received, newest first: no copy here,
 * behind by the sends not taken in, diverged by edits since, or in sync. Null
 * when nothing was received or the runtime's word is unknown.
 */
export function syncHeadline(sends: readonly ShareSendView[], copy: ShareCopyState | null): string | null {
  if (copy && copy.copy === null) return "No copy here";
  const received = sends.filter((send) => send.direction === "received");
  const behind = received.filter((send) => send.sync === "behind").length;
  if (behind > 0) return `Behind: ${behind} ${behind === 1 ? "send" : "sends"} you have not taken in`;
  const newest = [...received].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
  switch (newest?.sync) {
    case "in_sync":
      return "In sync";
    case "diverged":
      return "Diverged: your edits since your last send";
    case "missing":
      return "No copy here";
    default:
      return null;
  }
}

/** What a send was built on, named by hash among the listed sends. */
export function builtOnWords(send: ShareSendView, sends: readonly ShareSendView[], now: number): string {
  if (send.builtOnSha256 === null) return "a new file";
  const base = sends.find((other) => other.sendId !== send.sendId && other.sha256 === send.builtOnSha256);
  if (!base) return "built on a copy you never received";
  const when = base.createdAt === null ? "" : ` of ${formatAge(Math.max(0, now - base.createdAt))}`;
  return base.sender.self ? `built on your send${when}` : `built on ${base.sender.name || "a member"}'s send${when}`;
}

/** A send's hunks as diff lines, at most `max`, with whether any were left out. */
export function hunkLines(hunks: readonly ShareHunk[], max = SEND_DIFF_MAX_LINES): { lines: string[]; cut: boolean } {
  const lines: string[] = [];
  for (const hunk of hunks) {
    if (lines.length >= max) return { lines, cut: true };
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) {
      if (lines.length >= max) return { lines, cut: true };
      lines.push(line);
    }
  }
  return { lines, cut: false };
}
