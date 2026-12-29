import { useCallback, useEffect, useMemo, useState } from "react";
import type { GatewayClient } from "./client";
import { useGateway } from "./hooks";

export type ExecApprovalDecision = "allow-once" | "allow-always" | "deny";

/**
 * Whether the card may offer Always, and which program it names.
 *
 * Always means the program, with any arguments, for good, interpreters
 * included (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 8). The
 * runtime is still the authority on whether it would keep the answer, and says
 * so per request in `alwaysAllowPersists`: a command the host cannot keep an
 * entry for is not kept. A recursive forced delete offers Always like any other
 * command (operator, 2026-10-20): the agent confirms it itself every time, and
 * Always only spares the operator the card. Under a policy with nothing durable
 * to write (anything but `allowlist`) there is no Always to give. A request
 * that does not say its policy (an older runtime) is offered it, and the
 * runtime treats it as Once if it cannot keep it.
 */
export function describeAlwaysAllow(request: {
  security?: string | null;
  resolvedPath?: string | null;
  alwaysAllowPersists?: boolean | null;
}): { offered: boolean; program?: string } {
  if (request.alwaysAllowPersists === false) return { offered: false };
  const security = typeof request.security === "string" ? request.security.trim() : "";
  if (security && security !== "allowlist") return { offered: false };
  const resolved = typeof request.resolvedPath === "string" ? request.resolvedPath.trim() : "";
  const program = resolved ? resolved.split(/[\\/]/).filter(Boolean).pop() : undefined;
  return { offered: true, ...(program ? { program } : {}) };
}

/**
 * The programs an approval asks about: the gate's own list when it sent one,
 * else the one program the request resolved to (an older runtime), else none,
 * and the question then asks about "this command" rather than guessing.
 */
export function approvalProgramsOf(request: {
  programs?: readonly string[] | null;
  resolvedPath?: string | null;
}): string[] {
  const listed = (request.programs ?? []).map((program) => program.trim()).filter(Boolean);
  if (listed.length > 0) return listed;
  const resolved = typeof request.resolvedPath === "string" ? request.resolvedPath.trim() : "";
  const name = resolved ? resolved.split(/[\\/]/).filter(Boolean).pop() : undefined;
  return name ? [name] : [];
}

/**
 * How long a card waits quietly in its chat before the bell, the sound and the
 * notifications panel take it up (section 8 of the plan). Most answers come
 * inside it, and an answer the operator is already giving does not need a bell.
 */
export const APPROVAL_QUIET_MS = 2 * 60 * 1000;

/** The last stretch of the approval window, when the card says "Expires soon". */
export const APPROVAL_EXPIRES_SOON_MS = 60 * 1000;

/**
 * How long an approval that nobody answered stays on the operator's list.
 *
 * A card that expires is not a card that never happened: on 2026-09-07 three
 * prompts sat expired in a chat while this list said "no pending approvals",
 * and the operator's click, half an hour later, produced "Failed to submit
 * approval". An expired entry stays visible and MARKED for an hour, so the list
 * and the chat tell the same story. It matches the window the gateway keeps the
 * id for, which is what lets a late click say when it expired.
 */
export const EXPIRED_APPROVAL_VISIBLE_MS = 60 * 60 * 1000;

/** The runtime's refusal code for a resolve that arrived after the timeout. */
export const APPROVAL_EXPIRED_ERROR = "approval_expired";

export type ExecApprovalRequest = {
  command: string;
  commandPreview?: string;
  cwd?: string | null;
  host?: string | null;
  agentId?: string | null;
  sessionKey?: string | null;
  /** The chat the card is asked in when it is not the run's own: the operator's lead chat for a helper. */
  askSessionKey?: string | null;
  /** The exec policy the request was raised under; see describeAlwaysAllow. */
  security?: string | null;
  /** The program the command runs, which an allow-always adds to the allowed list. */
  resolvedPath?: string | null;
  /** Whether the runtime would keep an allow-always answer; see describeAlwaysAllow. */
  alwaysAllowPersists?: boolean | null;
  /** Every program the command needs that is not allowed yet, as the gate listed them. */
  programs?: string[];
  /** A recursive forced delete the agent has confirmed: the card asks it as a delete. */
  recursiveForceDelete?: boolean;
  /** What that delete would remove, for the question "Can Nova delete build/?". */
  deleteTargets?: string[];
  /** A take-on card: the whole command open, and no approve until it is seen. */
  openCommand?: boolean;
  /** On a take-on card that asks to use a limit reset: its facts, read with `readLimitResetAsk`. */
  limitReset?: unknown;
  /** On a take-on card that asks to turn a provider or account back on: its facts, read with `readTurnOnAsk`. */
  turnOn?: unknown;
}

export type PendingExecApproval = {
  id: string;
  request: ExecApprovalRequest;
  createdAtMs: number;
  expiresAtMs: number;
  /** The snapshot said this one already expired. */
  expired?: boolean;
  /** When it expired, which is what the sentence names. */
  expiredAtMs?: number;
};

/** A resolve either landed, or it did not and the runtime said why. When the
 *  reason is the timeout, `expiredAtMs` is the instant the command was dropped. */
export type ExecApprovalResolveResult = { ok: boolean; expiredAtMs?: number };

/** A list of non-empty strings off the wire, or nothing. */
export function readStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

function readPendingApproval(value: unknown): PendingExecApproval | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const request = record.request;
  if (!request || typeof request !== "object" || Array.isArray(request)) return undefined;
  const requestRecord = request as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    typeof record.createdAtMs !== "number" ||
    typeof record.expiresAtMs !== "number" ||
    typeof requestRecord.command !== "string"
  ) {
    return undefined;
  }
  return {
    id: record.id,
    createdAtMs: record.createdAtMs,
    expiresAtMs: record.expiresAtMs,
    // The gateway's own verdict, which beats this browser's clock: a snapshot
    // row marked expired is expired even if the two disagree by a second.
    ...(record.expired === true ? { expired: true as const } : {}),
    ...(typeof record.expiredAtMs === "number" ? { expiredAtMs: record.expiredAtMs } : {}),
    request: {
      command: requestRecord.command,
      commandPreview:
        typeof requestRecord.commandPreview === "string" ? requestRecord.commandPreview : undefined,
      cwd: typeof requestRecord.cwd === "string" ? requestRecord.cwd : null,
      host: typeof requestRecord.host === "string" ? requestRecord.host : null,
      agentId: typeof requestRecord.agentId === "string" ? requestRecord.agentId : null,
      sessionKey: typeof requestRecord.sessionKey === "string" ? requestRecord.sessionKey : null,
      security: typeof requestRecord.security === "string" ? requestRecord.security : null,
      resolvedPath:
        typeof requestRecord.resolvedPath === "string" ? requestRecord.resolvedPath : null,
      alwaysAllowPersists:
        typeof requestRecord.alwaysAllowPersists === "boolean" ? requestRecord.alwaysAllowPersists : null,
      ...optionalApprovalFacts(requestRecord),
    },
  };
}

function optionalApprovalFacts(record: Record<string, unknown>): Partial<ExecApprovalRequest> {
  const programs = readStringList(record.programs);
  const deleteTargets = readStringList(record.deleteTargets);
  return {
    ...(programs ? { programs } : {}),
    ...(record.recursiveForceDelete === true ? { recursiveForceDelete: true } : {}),
    ...(deleteTargets ? { deleteTargets } : {}),
    ...(record.openCommand === true ? { openCommand: true } : {}),
    ...(record.openCommand === true && record.limitReset ? { limitReset: record.limitReset } : {}),
    ...(record.openCommand === true && record.turnOn ? { turnOn: record.turnOn } : {}),
    ...(typeof record.askSessionKey === "string" && record.askSessionKey.trim()
      ? { askSessionKey: record.askSessionKey }
      : {}),
  };
}

/** The refusal the runtime sends when the id expired, read off the payload
 *  carrier a deliberate gateway refusal uses. Anything else reads as undefined,
 *  which the caller words as its own generic failure. */
function readExpiredAtMs(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const body = payload as { error?: unknown; expiredAtMs?: unknown };
  if (body.error !== APPROVAL_EXPIRED_ERROR) return undefined;
  return typeof body.expiredAtMs === "number" ? body.expiredAtMs : undefined;
}

/** Records worth showing: still pending, or expired inside the visible window.
 *  Returns the SAME array when nothing was dropped, so a caller can memo on it. */
function pruneVisible(records: PendingExecApproval[], now: number): PendingExecApproval[] {
  const cutoff = now - EXPIRED_APPROVAL_VISIBLE_MS;
  const kept = records.filter((record) => record.expiresAtMs > cutoff);
  return kept.length === records.length ? records : kept;
}

function sortedByAge(records: Iterable<PendingExecApproval>): PendingExecApproval[] {
  return [...records].sort((left, right) => left.createdAtMs - right.createdAtMs);
}

/**
 * What an expired approval says, in one sentence, wherever it is shown.
 *
 * Both the chat card and the operator's list say it, so it has one owner: two
 * wordings would read as two different things having happened. It names the
 * time (the operator's own clock), states the consequence -- the command did
 * not run -- and gives the way out, because "expired" alone leaves a person
 * wondering whether the work is half done.
 */
export function expiredApprovalMessage(expiredAtMs: number): string {
  const time = new Date(expiredAtMs).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  return `Expired at ${time}, the command was not run; ask the agent to run it again.`;
}

export async function resolveExecApproval(
  gateway: GatewayClient,
  id: string,
  decision: ExecApprovalDecision,
): Promise<ExecApprovalResolveResult> {
  const response = await gateway.request("exec.approval.resolve", { id, decision });
  if (response.ok) return { ok: true };
  return { ok: false, expiredAtMs: readExpiredAtMs(response.payload) };
}

/** The longest delay a browser's timer holds, about 24.8 days; it fires at once when given more. */
const LONGEST_TIMER_MS = 2_147_483_647;

export function useExecApprovals() {
  const gateway = useGateway();
  const [records, setRecords] = useState<PendingExecApproval[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [clockTick, setClockTick] = useState(0);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (gateway.status !== "connected") return;
    try {
      const response = await gateway.request("exec.approval.list", {});
      if (!response.ok) return;
      const payload = response.payload as { approvals?: unknown } | undefined;
      const rows = Array.isArray(payload?.approvals) ? payload.approvals : [];
      const listed = rows.map(readPendingApproval).filter(Boolean) as PendingExecApproval[];
      setRecords((current) => {
        // The snapshot carries the pending records AND the ones that expired
        // inside the hour, so a reload or a second browser sees what this
        // session watched time out. It still adds and never removes: removal is
        // the `resolved` event's job, and the clock's.
        //
        // The price is a record answered elsewhere while this client was
        // disconnected: it stays until its own timeout, then reads as expired
        // for the hour. Rare, self-clearing, and the wrong way round is worse.
        const byId = new Map(current.map((entry) => [entry.id, entry]));
        for (const record of listed) byId.set(record.id, record);
        return sortedByAge(pruneVisible([...byId.values()], Date.now()));
      });
    } catch {
      // Older runtimes have no snapshot method. Live events and /approve remain available.
    }
  }, [gateway]);

  useEffect(() => {
    const offRequested = gateway.on("exec.approval.requested", (payload) => {
      const record = readPendingApproval(payload);
      if (!record) return;
      setRecords((current) => {
        const byId = new Map(current.map((entry) => [entry.id, entry]));
        byId.set(record.id, record);
        return sortedByAge(pruneVisible([...byId.values()], Date.now()));
      });
    });
    const offResolved = gateway.on("exec.approval.resolved", (payload) => {
      const id =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as { id?: unknown }).id
          : undefined;
      if (typeof id === "string") {
        setRecords((current) => current.filter((entry) => entry.id !== id));
      }
    });
    const offStatus = gateway.onStatus((status) => {
      if (status === "connected") void refresh();
    });
    void refresh();
    return () => {
      offRequested();
      offResolved();
      offStatus();
    };
  }, [gateway, refresh]);

  // One timer, armed on the next instant something changes: an entry leaving
  // its quiet window (the bell takes it up), running out of time (it moves to
  // expired), or reaching the end of its visible hour (it is dropped). Nothing
  // is counted down in between, so a card can wait its half hour without the
  // tab re-rendering every second, and an empty list arms nothing. The instant
  // is taken afresh whenever the list changes, because the first entry after a
  // quiet spell would otherwise be classified against a stale one.
  useEffect(() => {
    const now = Date.now();
    setNowMs(now);
    let next = Number.POSITIVE_INFINITY;
    for (const record of records) {
      for (const at of [
        record.createdAtMs + APPROVAL_QUIET_MS,
        record.expiresAtMs,
        record.expiresAtMs + EXPIRED_APPROVAL_VISIBLE_MS,
      ]) {
        if (at > now && at < next) next = at;
      }
    }
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => {
      setRecords((current) => pruneVisible(current, Date.now()));
      setClockTick((tick) => tick + 1);
    }, Math.min(next - now, LONGEST_TIMER_MS));
    return () => window.clearTimeout(timer);
  }, [records, clockTick]);

  // The gateway's mark first, this browser's clock second. The count of things
  // needing an answer must never include one the gateway has already dropped.
  const isExpired = useCallback(
    (record: PendingExecApproval, now: number) => record.expired === true || record.expiresAtMs <= now,
    [],
  );
  const approvals = useMemo(
    () => records.filter((record) => !isExpired(record, nowMs)),
    [records, nowMs, isExpired],
  );
  const expired = useMemo(
    () => records.filter((record) => isExpired(record, nowMs)),
    [records, nowMs, isExpired],
  );
  // Still answerable and past the quiet window: what the bell, the sound and
  // the notifications panel show. Younger cards are in their chat only, except
  // a take-on card (`openCommand`): it holds the turn that raised it, so the
  // bell shows it at once (T-1207, the Arc lead, 7 Dec 2026 14:24).
  const overdue = useMemo(
    () =>
      approvals.filter(
        (record) => record.request.openCommand === true || nowMs - record.createdAtMs >= APPROVAL_QUIET_MS,
      ),
    [approvals, nowMs],
  );

  const resolve = useCallback(
    async (id: string, decision: ExecApprovalDecision): Promise<ExecApprovalResolveResult> => {
      setResolvingId(id);
      try {
        const result = await resolveExecApproval(gateway, id, decision);
        if (result.ok) {
          setRecords((current) => current.filter((entry) => entry.id !== id));
        }
        return result;
      } catch {
        return { ok: false };
      } finally {
        setResolvingId((current) => (current === id ? null : current));
      }
    },
    [gateway],
  );

  return { approvals, overdue, expired, resolvingId, resolve, refresh };
}
