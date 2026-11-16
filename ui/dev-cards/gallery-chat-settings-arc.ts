/**
 * The chat settings gallery as an arc's main chat (`?arc=main`, or `?arc=given` with the operator's go-ahead already
 * given): this browser already knows the chat leads the arc's top division, as a team read would have told it, and
 * `arc.approve` answers as the runtime does (runtime/src/sessions/arc-approval-rpc.ts), so the information panel's
 * "Arc go-ahead" (src/components/chat/ArcGoAhead.tsx) can be given and withdrawn. Nothing here ships; it sits outside
 * the app's entry graph.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";
import { rememberSessions } from "../src/hooks/useKnownSession";

/** When the gallery says the go-ahead was given. */
const GIVEN_AT = Date.parse("2026-11-14T16:20:00Z");

export function installArcMainChat(gateway: GatewayClient, sessionKey: string, given: boolean): void {
  let approvedAt: number | undefined = given ? GIVEN_AT : undefined;
  rememberSessions(gateway, [
    {
      key: sessionKey,
      agentId: "main",
      childKeys: [],
      role: "root",
      depth: 0,
      arcTeamsLed: ["div-7c41"],
      ...(approvedAt === undefined ? {} : { arcApprovedAt: approvedAt }),
    },
  ]);
  const original = gateway.request.bind(gateway);
  gateway.request = async (method: string, params: Record<string, unknown> = {}): Promise<ResponseFrame> => {
    if (method !== "arc.approve") return original(method, params);
    const approved = params.approved === true;
    const changed = approved !== (approvedAt !== undefined);
    approvedAt = approved ? (approvedAt ?? Date.now()) : undefined;
    const payload = { ok: true, sessionKey, approved, changed, ...(approvedAt === undefined ? {} : { arcApprovedAt: approvedAt }) };
    return { type: "res", id: method, ok: true, payload };
  };
}
