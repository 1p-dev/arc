import type { SessionEntry } from "../config/sessions/types.js";
import type { AgedNamedWait } from "../journal/open-waits.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import { isManagerRole } from "../sessions/session-role.js";
import { OPEN_WAIT_LIMIT, OPEN_WAIT_MAX_AGE_MS } from "./open-wait-check.js";
import { quoteSessionName } from "./session-branch-halt.js";

/**
 * Pure decision and wording for stale `session` and `task` journal waits that
 * carry no `time` deadline (T-1202-runtime-flags-stale-waits-and-overloaded-workers):
 * once such a wait sits open for `STALE_WAIT_AGE_MS` without a newer entry,
 * both the task's lead and the operator's chat (`rootKey`) are flagged once,
 * batched per recipient. Gateway reads and delivery live in
 * `gateway/stale-wait-sweep.ts`.
 */

/** Age after which an open `session` or `task` wait with no time set is flagged. */
export const STALE_WAIT_AGE_MS = 4 * 60 * 60_000;
/** Periodic cadence of the indexed stale-wait sweep. */
export const STALE_WAIT_SWEEP_INTERVAL_MS = 15 * 60_000;
/** Maximum candidate open waits evaluated per sweep pass. */
export const STALE_WAIT_SCAN_LIMIT = 200;
/** Waits older than this are left alone, matching `open-wait-check.ts`. */
export const STALE_WAIT_MAX_AGE_MS = OPEN_WAIT_MAX_AGE_MS;

export type StaleWaitRecipientRole = "lead" | "operator";

export type StaleWaitTarget = {
  sessionKey: string;
  role: StaleWaitRecipientRole;
};

export type StaleWaitAlertBatch = {
  recipientKey: string;
  role: StaleWaitRecipientRole;
  waits: AgedNamedWait[];
};

export type StaleWaitSessionState = {
  canonicalKey: string;
  row: Pick<
    SessionEntry,
    "reportsTo" | "spawnedBy" | "parentSessionKey" | "rootSessionKey" | "role" | "label" | "haltedAt" | "acp"
  >;
  trashed: boolean;
};

function isLive(session: StaleWaitSessionState | undefined): session is StaleWaitSessionState {
  return Boolean(session && !session.trashed && typeof session.row.haltedAt !== "number");
}

function sameKey(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

/**
 * Resolves the live recipients for one aged `session`/`task` wait:
 * - If the writer is missing, trashed, or halted, returns none (stopped/dead sessions are not silently waiting).
 * - If the writer is a division lead directly under the operator's chat (`leadKey === rootKey` and manager role),
 *   flags both the division lead itself (`lead`) and the operator's chat (`operator`).
 * - Otherwise flags the writer's live lead (`lead`) and the operator's chat (`operator`), deduplicated when they match.
 */
export function resolveStaleWaitRecipients(params: {
  wait: AgedNamedWait;
  readSession: (sessionKey: string) => StaleWaitSessionState | undefined;
}): StaleWaitTarget[] {
  const writer = params.readSession(params.wait.sessionKey);
  if (!isLive(writer)) {
    return [];
  }
  const leadKey = leadKeyOf(writer.row) ?? params.wait.managerKey ?? null;
  const rootKey = writer.row.rootSessionKey?.trim() || params.wait.rootKey?.trim() || null;
  const writerIsRoot = sameKey(writer.canonicalKey, rootKey);
  const leadIsRoot = sameKey(leadKey, rootKey);
  const candidates: StaleWaitTarget[] = [];

  if (!writerIsRoot) {
    if (leadIsRoot && isManagerRole(writer.row.role)) {
      candidates.push({ sessionKey: writer.canonicalKey, role: "lead" });
    } else if (leadKey && !leadIsRoot) {
      candidates.push({ sessionKey: leadKey, role: "lead" });
    }
  }
  if (rootKey) {
    candidates.push({ sessionKey: rootKey, role: "operator" });
  } else if (leadKey && candidates.length === 0) {
    candidates.push({ sessionKey: leadKey, role: "lead" });
  }

  const seen = new Set<string>();
  const liveTargets: StaleWaitTarget[] = [];
  for (const target of candidates) {
    const resolved = params.readSession(target.sessionKey);
    if (!isLive(resolved)) {
      continue;
    }
    const lower = resolved.canonicalKey.toLowerCase();
    if (seen.has(lower)) {
      continue;
    }
    seen.add(lower);
    liveTargets.push({ sessionKey: resolved.canonicalKey, role: target.role });
  }
  return liveTargets;
}

/** Groups aged waits into at most one batched alert per recipient, capped at `OPEN_WAIT_LIMIT` waits per batch. */
export function groupStaleWaitAlerts(params: {
  waits: readonly AgedNamedWait[];
  readSession: (sessionKey: string) => StaleWaitSessionState | undefined;
}): {
  batches: StaleWaitAlertBatch[];
  recipientsByEntry: Map<number, string[]>;
} {
  const byRecipient = new Map<string, StaleWaitAlertBatch>();
  const recipientsByEntry = new Map<number, string[]>();

  for (const wait of params.waits) {
    const targets = resolveStaleWaitRecipients({ wait, readSession: params.readSession });
    if (targets.length === 0) {
      continue;
    }
    const assigned: string[] = [];
    for (const target of targets) {
      const key = target.sessionKey.toLowerCase();
      let batch = byRecipient.get(key);
      if (!batch) {
        batch = { recipientKey: target.sessionKey, role: target.role, waits: [] };
        byRecipient.set(key, batch);
      } else if (target.role === "operator") {
        batch.role = "operator";
      }
      if (batch.waits.length < OPEN_WAIT_LIMIT) {
        batch.waits.push(wait);
        assigned.push(target.sessionKey);
      }
    }
    if (assigned.length > 0) {
      recipientsByEntry.set(wait.entryId, assigned);
    }
  }

  return { batches: [...byRecipient.values()], recipientsByEntry };
}

const MAX_LINE = 160;

function shortLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line;
}

function formatAgeHours(waitAt: number, nowMs: number): string {
  const hours = Math.max(1, Math.round((nowMs - waitAt) / (60 * 60_000)));
  return `${hours}h`;
}

/** Plain-word runtime text listing all newly stale `session`/`task` waits for one recipient. */
export function buildStaleWaitNoticeText(params: {
  role: StaleWaitRecipientRole;
  waits: readonly AgedNamedWait[];
  nowMs: number;
}): string {
  const count = params.waits.length;
  const heading =
    params.role === "operator"
      ? `${count === 1 ? "A journal task has" : `${count} journal tasks have`} been waiting on another session or task with no time set for over 4 hours:`
      : `${count === 1 ? "A journal task in your area has" : `${count} journal tasks in your area have`} been waiting on another session or task with no time set for over 4 hours:`;
  const lines = params.waits.map((wait) => {
    const who =
      wait.who && wait.who !== wait.sessionKey ? `${quoteSessionName(wait.who)} (${wait.sessionKey})` : wait.sessionKey;
    const said = JSON.stringify(shortLine(wait.headline ?? wait.note));
    const age = formatAgeHours(wait.at, params.nowMs);
    return `- task ${JSON.stringify(wait.taskId)} (${who}), ${wait.status} ${age} since ${new Date(wait.at).toISOString()} on ${wait.waitsOn.kind} ${JSON.stringify(wait.waitsOn.ref)}, ${said}.`;
  });
  return [
    heading,
    ...lines,
    "Check whether the waited-on work is stuck, nudge or close the task, or write a fresh journal entry with a waitsOn time. This notice comes from the runtime, not from a person, and fires once per journal entry.",
  ].join("\n");
}
