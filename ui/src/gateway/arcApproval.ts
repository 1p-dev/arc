import type { GatewayClient } from "@/gateway/client";

/**
 * The operator's go-ahead for an arc: `arc.approve { sessionKey, approved }`
 * on the arc's main chat (runtime/src/sessions/arc-approval-rpc.ts). Only the
 * operator's own connection gives it, which this dashboard is; anyone may
 * withdraw it. Resolves with the time the runtime now records, undefined once
 * withdrawn; throws with the runtime's words when refused (`operator_only`,
 * `not_arc_top`, `unknown_session`).
 */
export async function setArcApproval(
  gw: GatewayClient,
  sessionKey: string,
  approved: boolean,
): Promise<number | undefined> {
  const res = await gw.request("arc.approve", { sessionKey, approved });
  if (!res.ok) throw new Error(res.error?.message ?? "The arc's go-ahead could not be changed.");
  const payload = (res.payload ?? {}) as { ok?: boolean; message?: string; arcApprovedAt?: unknown };
  if (payload.ok === false) throw new Error(payload.message ?? "The arc's go-ahead could not be changed.");
  return approved && typeof payload.arcApprovedAt === "number" ? payload.arcApprovedAt : undefined;
}
