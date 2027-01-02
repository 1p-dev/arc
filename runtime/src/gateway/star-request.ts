import type { DatabaseSync } from "node:sqlite";
import { ONBOARDING_SESSION_KEY } from "../platform/onboarding-constants.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { isA2aSessionKeyShape, normalizeSessionKey } from "../sessions/session-key-utils.js";
import { isPrimaryOwnerClient } from "../sidebar/operator-participation.js";
import { readUiPrefs, updateUiPrefs } from "../ui-prefs/store.js";
import { connectionUser } from "./connection-user.js";
import { peekProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import { isDirectOwnerOperatorCaller } from "./server-methods/agent-config-writer.js";
import type { GatewayClient } from "./server-methods/types.js";
import { readReplyChatFacts } from "./server-reply-alerts.js";

export const STAR_REQUEST_PREFS_KEY = "home.starRequest";
function nextStarPatch(v: unknown): Record<string, unknown> | null {
  const r = v && typeof v === "object" && !Array.isArray(v) ? (v as { dismissed?: unknown; done?: unknown }) : null;
  const done = typeof r?.done === "number" && Number.isFinite(r.done) ? Math.max(0, Math.floor(r.done)) : 0;
  return r?.dismissed === true || done >= 3 ? null : { [STAR_REQUEST_PREFS_KEY]: { done: done + 1 } };
}
const isCompose = () => process.env.PLAYER_ONE_DEPLOY === "compose";
export function isStarRequestOwner(c: GatewayClient | undefined, db?: DatabaseSync): boolean {
  if (!isCompose() || c?.connect.role !== "operator" || !isDirectOwnerOperatorCaller(c)) {
    return false;
  }
  try {
    const auth = peekProcessPlayerOneAuthService();
    return !(auth?.listUsers().length && !connectionUser(c)) && isPrimaryOwnerClient(c, db);
  } catch {
    return false;
  }
}
export async function recordStarRequestAnswer(
  reply: { sessionKey: string; aborted?: boolean; initiatorConnId?: string },
  clients: Iterable<GatewayClient>,
  db?: DatabaseSync,
): Promise<boolean> {
  const key = normalizeSessionKey(reply.sessionKey);
  if (reply.aborted || !reply.initiatorConnId || !key || key === ONBOARDING_SESSION_KEY || isA2aSessionKeyShape(key)) {
    return false;
  }
  const initiator = [...clients].find((c) => c.connId === reply.initiatorConnId);
  const facts = isStarRequestOwner(initiator, db) ? readReplyChatFacts(key) : null;
  const notChat = !facts || facts.chatKind !== "chat" || facts.workerSession || facts.pretend;
  if (notChat || !nextStarPatch(readUiPrefs(db ?? getPlayerOneDb())[STAR_REQUEST_PREFS_KEY])) {
    return false;
  }
  const step = (t: DatabaseSync) =>
    STAR_REQUEST_PREFS_KEY in updateUiPrefs((p) => nextStarPatch(p[STAR_REQUEST_PREFS_KEY]) ?? {}, t);
  return db ? step(db) : await runPlayerOneDbWrite(() => step(getPlayerOneDb()));
}
