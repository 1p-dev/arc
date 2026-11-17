/**
 * The chat settings gallery as an arc's main chat (`?arc=main`, or `?arc=given` with the operator's go-ahead already
 * given): this browser already knows the chat is the arc's main chat, as a team read would have told it (`arcMain`,
 * for a management chat that leads no division, as every arc made since 17 Nov 2026 has), and `arc.approve` answers as
 * the runtime does (runtime/src/sessions/arc-approval-rpc.ts), so the information panel's "Go-ahead for this arc"
 * (src/components/chat/ArcGoAhead.tsx) can be given and withdrawn. `?arc=old` is the shape before that, a main chat
 * that led the first division itself, and `?arc=division` a division's lead, which shows no go-ahead. Nothing here
 * ships; it sits outside the app's entry graph.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";
import { rememberSessions } from "../src/hooks/useKnownSession";
import type { SessionGroupMemberRow } from "../src/monitors/hooks";

/** When the gallery says the go-ahead was given. */
const GIVEN_AT = Date.parse("2026-11-14T16:20:00Z");

export type ArcShape = "main" | "given" | "old" | "division";

/** What a team read tells this browser about the open chat, in each shape the gallery shows. */
const SHAPES: Record<ArcShape, Partial<SessionGroupMemberRow>> = {
  main: { arcMain: true },
  given: { arcMain: true },
  old: { arcTeamsLed: ["div-7c41"] },
  division: {
    parentKey: "agent:main:chat-1",
    depth: 1,
    role: "child",
    arcTeam: "div-7c41",
    arcTeamsLed: ["div-7c41"],
    sessionRole: "manager",
  },
};

export function installArcMainChat(gateway: GatewayClient, sessionKey: string, shape: ArcShape): void {
  let approvedAt: number | undefined = shape === "given" ? GIVEN_AT : undefined;
  rememberSessions(gateway, [
    {
      key: sessionKey,
      agentId: "main",
      childKeys: [],
      role: "root",
      depth: 0,
      ...SHAPES[shape],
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
