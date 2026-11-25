// The heavy half of a harness session's endpoint route, loaded on the first harness that routes: it reaches the
// accounts, the routing table, the key store and the seat listener, which no other session needs.
export { harnessPoolRoutingAccount } from "../../gateway/harness-pool/plan-account.js";
export { readHarnessEndpointModels } from "../../gateway/harness-pool/served-models.js";
export {
  endTakenHarnessSessionKey,
  ensureHarnessSessionKey,
  harnessSessionWasRouted,
} from "../../seat-keys/harness-session.js";

/** The halt standing on a harness session's row, with its lead; none when it is not stopped or will not read. */
export async function harnessSessionStop(sessionKey: string): Promise<{ haltedAt: number; lead?: string } | undefined> {
  const [{ loadSessionEntry }, { sessionStopOf }] = await Promise.all([
    import("../../gateway/session-utils.lookup.js"),
    import("../../sessions/session-stopped.js"),
  ]);
  try {
    return sessionStopOf(loadSessionEntry(sessionKey).entry);
  } catch {
    return undefined;
  }
}
