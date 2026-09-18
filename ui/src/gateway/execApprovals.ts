import { useCallback, useEffect, useMemo, useState } from "react";
import type { GatewayClient } from "./client";
import { useGateway } from "./hooks";

export type ExecApprovalDecision = "allow-once" | "allow-always" | "deny";

/**
 * What an "Always allow" answer will do, which decides whether the button is
 * offered and what it names.
 *
 * The runtime makes an allow-always durable only under `allowlist` security:
 * it adds the command's program to the agent's allowed list, so every later
 * command of that program runs without a card (one answer on an `ssh ...`
 * covers every later `ssh ...`). Under any other policy there is nothing
 * durable to write and the answer would be a Run with a misleading name, so it
 * is not offered. A request that does not say its policy (an older runtime) is
 * offered it: the runtime is the authority and treats it as Run if it cannot
 * keep it.
 *
 * `alwaysAllowPersists` is that authority answering for itself, and it decides
 * the question outright. It is false for a program that runs whatever code it
 * is given -- a standing entry for `python3` admits `python3 -c '<anything>'`,
 * which is not what answering one card agreed to -- so the runtime writes no
 * entry and the button is not offered.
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
  /** The exec policy the request was raised under; see describeAlwaysAllow. */
  security?: string | null;
  /** The program the command runs, which an allow-always adds to the allowed list. */
  resolvedPath?: string | null;
  /** Whether the runtime would keep an allow-always answer; see describeAlwaysAllow. */
  alwaysAllowPersists?: boolean | null;
};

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
    },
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

/**
 * The wait remaining, in `m:ss`. Seconds matter here in a way they do not in
 * the shared duration formatter, which collapses anything under a minute to
 * "1m": an approval times out in two minutes, so the last thirty seconds are
 * the whole decision. `"0:00"` once it has passed, and the caller swaps in the
 * expired sentence at that point.
 */
export function formatApprovalCountdown(msRemaining: number): string {
  const total = Math.max(0, Math.ceil(msRemaining / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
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

export function useExecApprovals() {
  const gateway = useGateway();
  const [records, setRecords] = useState<PendingExecApproval[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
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

  // One tick a second while anything is on the list: it moves entries from
  // pending to expired on time, drives the countdown, and drops an entry once
  // its hour is up. Nothing on the list, no timer.
  useEffect(() => {
    if (records.length === 0) return;
    const tick = () => {
      const now = Date.now();
      setNowMs(now);
      setRecords((current) => pruneVisible(current, now));
    };
    // Once straight away: the clock stops while the list is empty, so the first
    // entry after a quiet spell would otherwise be classified against a stale
    // instant.
    tick();
    const timer = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timer);
  }, [records.length]);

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

  return { approvals, expired, resolvingId, resolve, refresh };
}
