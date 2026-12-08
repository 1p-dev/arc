/**
 * Disconnecting accounts that a pool change would leave in no pool (D-1207: removing an account from its last pool
 * disconnects it). After the one confirm, the Accounts page disconnects them one at a time through `onboard.auth.remove`,
 * as Disconnect does, and applies the pool change (a save, a delete) only when every one went. It stops at the first
 * that asks its own question (chats that use it, its plan, a router's accounts) or fails: that one is handed to its own
 * ask, nothing after it is touched, and the change is not applied (Plan Owner, 7 Dec 2026 19:33). A retry then gets
 * the runtime's refusal again for what is left.
 */

export type RemoveResponse = { ok: boolean; payload?: unknown; error?: { code?: string; message?: string; details?: unknown } };

export type DisconnectInTurnResult = {
  done: number;
  total: number;
  stopped?: { id: string; name: string; asks: boolean; message?: string };
  applied: boolean;
};

export async function disconnectThenApply(params: {
  ids: readonly string[];
  nameOf: (id: string) => string;
  /** `onboard.auth.remove` for one account. */
  remove: (id: string) => Promise<RemoveResponse>;
  /** Whether an answer is the disconnect's own question (references, plan, router accounts) rather than a failure. */
  asksOwnQuestion: (res: RemoveResponse) => boolean;
  /** Accounts the page disconnects its own way (a config-defined one): always handed over. */
  handledElsewhere?: (id: string) => boolean;
  /** Show this account's own ask (or its own flow); the page's Disconnect does this. */
  handOver: (id: string) => void;
  /** The pool change, once every account is disconnected. */
  apply: () => Promise<void>;
}): Promise<DisconnectInTurnResult> {
  const total = params.ids.length;
  let done = 0;
  for (const id of params.ids) {
    const name = params.nameOf(id);
    if (params.handledElsewhere?.(id)) {
      params.handOver(id);
      return { done, total, stopped: { id, name, asks: true }, applied: false };
    }
    let res: RemoveResponse;
    try {
      res = await params.remove(id);
    } catch (err) {
      return { done, total, stopped: { id, name, asks: false, message: err instanceof Error ? err.message : String(err) }, applied: false };
    }
    if (res.ok) {
      done += 1;
      continue;
    }
    if (params.asksOwnQuestion(res)) {
      params.handOver(id);
      return { done, total, stopped: { id, name, asks: true }, applied: false };
    }
    return {
      done,
      total,
      stopped: { id, name, asks: false, ...(res.error?.message ? { message: res.error.message } : {}) },
      applied: false,
    };
  }
  await params.apply();
  return { done, total, applied: true };
}

/** What the page says when it stopped part way: "1 of 3 disconnected; X asks first, so G1 wasn't changed. …" */
export function disconnectStopNote(result: DisconnectInTurnResult, poolName?: string): string {
  const stopped = result.stopped;
  if (!stopped) return "";
  const what = poolName ? `, so ${poolName} wasn't changed` : "";
  const why = stopped.asks
    ? `${stopped.name} asks first${what}. Answer it, then try again.`
    : `${stopped.name} couldn't be disconnected${stopped.message ? ` (${stopped.message})` : ""}${what}.`;
  return `${result.done} of ${result.total} disconnected; ${why}`;
}
