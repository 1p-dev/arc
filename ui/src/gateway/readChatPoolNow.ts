import { parsePoolContext, type PoolContext } from "./poolContext";

interface PoolReadGateway {
  request(method: string, params?: Record<string, unknown>): Promise<{ ok: boolean; payload?: unknown }>;
}

/**
 * A chat's pool facts as the runtime has them now, for a check right before a pick is saved: the chat may have moved to
 * another project, or the project's rules may have changed, since the page read them. Null when they can't be read.
 * `newChatProjectId` is the project a new chat is filed under. The runtime goes by it only while it has no chat stored.
 */
export async function readChatPoolNow(
  gw: PoolReadGateway,
  sessionKey: string,
  newChatProjectId?: string,
): Promise<PoolContext | null> {
  try {
    const res = await gw.request("routing.test", {
      context: { chatSessionKey: sessionKey, ...(newChatProjectId ? { projectId: newChatProjectId } : {}) },
    });
    return res.ok ? parsePoolContext(res.payload) : null;
  } catch {
    return null;
  }
}
