/**
 * The operator's hang-up button. `phoneLine.end` takes the chat's session key,
 * finds the live telephone call registered on it, asks the provider to end
 * through the line's recipe and takes the normal exit. Owner-only: the button
 * belongs to the operator's UI, not to a caller's turn.
 */
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { getVoiceSession } from "../sessions.js";
import { readTelephonyCallMetadata } from "./entries.js";
import { endTelephonyCall } from "./exit.js";

const log = createSubsystemLogger("phone-lines");

export type PhoneLineGatewayDeps = {
  getVoiceSession: typeof getVoiceSession;
  endTelephonyCall: typeof endTelephonyCall;
};

const DEFAULT_DEPS: PhoneLineGatewayDeps = { getVoiceSession, endTelephonyCall };

type Respond = (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void;
type HandlerOptions = {
  params?: Record<string, unknown>;
  respond: Respond;
  client?: { connect?: { scopes?: unknown } } | null;
};

function isOwner(client: HandlerOptions["client"]): boolean {
  const scopes = client?.connect?.scopes;
  return Array.isArray(scopes) && scopes.includes(ADMIN_SCOPE);
}

function readString(params: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = params?.[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

/** The handler behind `phoneLine.end`, exported so it can be driven without a gateway. */
export function createPhoneLineEndHandler(deps: Partial<PhoneLineGatewayDeps> = {}) {
  const resolved: PhoneLineGatewayDeps = { ...DEFAULT_DEPS, ...deps };
  return async ({ params, respond, client }: HandlerOptions): Promise<void> => {
    if (!isOwner(client)) {
      respond(false, undefined, {
        code: "phone_line_owner_only",
        message: "Only the operator can end a telephone call from the chat.",
      });
      return;
    }
    const sessionKey = readString(params, "sessionKey", "session_key");
    if (!sessionKey) {
      respond(false, undefined, { code: "phone_line_missing_session", message: "Provide sessionKey." });
      return;
    }
    const session = resolved.getVoiceSession({ sessionKey });
    const meta = session ? readTelephonyCallMetadata(session) : undefined;
    if (!session || !meta) {
      respond(false, undefined, { code: "phone_line_no_live_call", message: "No live telephone call on this chat." });
      return;
    }
    const result = await resolved.endTelephonyCall({ session, reason: "operator", askProvider: true });
    log.info(`phoneLine.end ${sessionKey} call=${session.callId} ended=${result.ended}`);
    respond(true, {
      ended: result.ended,
      callId: session.callId,
      lineId: meta.lineId,
      ...(result.provider ? { provider: result.provider } : {}),
    });
  };
}

export function registerPhoneLineGatewayMethods(
  api: PlayerOnePluginApi,
  deps: Partial<PhoneLineGatewayDeps> = {},
): void {
  api.registerGatewayMethod("phoneLine.end", createPhoneLineEndHandler(deps) as never);
}
