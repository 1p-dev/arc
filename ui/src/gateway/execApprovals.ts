import { useCallback, useEffect, useState } from "react";
import type { GatewayClient } from "./client";
import { useGateway } from "./hooks";

export type ExecApprovalDecision = "allow-once" | "deny";

export type ExecApprovalRequest = {
  command: string;
  commandPreview?: string;
  cwd?: string | null;
  host?: string | null;
  agentId?: string | null;
  sessionKey?: string | null;
};

export type PendingExecApproval = {
  id: string;
  request: ExecApprovalRequest;
  createdAtMs: number;
  expiresAtMs: number;
};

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
    request: {
      command: requestRecord.command,
      commandPreview:
        typeof requestRecord.commandPreview === "string" ? requestRecord.commandPreview : undefined,
      cwd: typeof requestRecord.cwd === "string" ? requestRecord.cwd : null,
      host: typeof requestRecord.host === "string" ? requestRecord.host : null,
      agentId: typeof requestRecord.agentId === "string" ? requestRecord.agentId : null,
      sessionKey: typeof requestRecord.sessionKey === "string" ? requestRecord.sessionKey : null,
    },
  };
}

function sortedActive(records: Iterable<PendingExecApproval>): PendingExecApproval[] {
  const now = Date.now();
  return [...records]
    .filter((record) => record.expiresAtMs > now)
    .sort((left, right) => left.createdAtMs - right.createdAtMs);
}

export async function resolveExecApproval(
  gateway: GatewayClient,
  id: string,
  decision: ExecApprovalDecision,
): Promise<boolean> {
  const response = await gateway.request("exec.approval.resolve", { id, decision });
  return response.ok;
}

export function useExecApprovals() {
  const gateway = useGateway();
  const [approvals, setApprovals] = useState<PendingExecApproval[]>([]);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (gateway.status !== "connected") return;
    try {
      const response = await gateway.request("exec.approval.list", {});
      if (!response.ok) return;
      const payload = response.payload as { approvals?: unknown } | undefined;
      const rows = Array.isArray(payload?.approvals) ? payload.approvals : [];
      setApprovals(
        sortedActive(rows.map(readPendingApproval).filter(Boolean) as PendingExecApproval[]),
      );
    } catch {
      // Older gateways have no snapshot method. Live events and /approve remain available.
    }
  }, [gateway]);

  useEffect(() => {
    const offRequested = gateway.on("exec.approval.requested", (payload) => {
      const record = readPendingApproval(payload);
      if (!record) return;
      setApprovals((current) => {
        const byId = new Map(current.map((entry) => [entry.id, entry]));
        byId.set(record.id, record);
        return sortedActive(byId.values());
      });
    });
    const offResolved = gateway.on("exec.approval.resolved", (payload) => {
      const id =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as { id?: unknown }).id
          : undefined;
      if (typeof id === "string") {
        setApprovals((current) => current.filter((entry) => entry.id !== id));
      }
    });
    const offStatus = gateway.onStatus((status) => {
      if (status === "connected") void refresh();
    });
    void refresh();
    const pruneTimer = window.setInterval(() => {
      setApprovals((current) => sortedActive(current));
    }, 1_000);
    return () => {
      offRequested();
      offResolved();
      offStatus();
      window.clearInterval(pruneTimer);
    };
  }, [gateway, refresh]);

  const resolve = useCallback(
    async (id: string, decision: ExecApprovalDecision): Promise<boolean> => {
      setResolvingId(id);
      try {
        const ok = await resolveExecApproval(gateway, id, decision);
        if (ok) {
          setApprovals((current) => current.filter((entry) => entry.id !== id));
        }
        return ok;
      } catch {
        return false;
      } finally {
        setResolvingId((current) => (current === id ? null : current));
      }
    },
    [gateway],
  );

  return { approvals, resolvingId, resolve, refresh };
}
