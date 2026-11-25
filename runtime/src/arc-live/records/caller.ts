/**
 * Who `arc.records.list` answers. It reads files off the host, so the rule is
 * stated here, in the method, and not left to the project check alone:
 *
 * - the operator's own connection (`isOperatorCaller`): their UI, CLI or RPC
 *   client;
 * - an Arc app's connection (`client.internal.app`, a mark the connect handler
 *   sets and no frame can), since the org view is the arc-live app. An
 *   installation's own app (`source: "arc"`) is answered for the chat's
 *   project, as `arc.tree` answers it; a project's app only for its own
 *   project's chats (and told the same for an unknown chat as for another
 *   project's, `chatAccess`), and one that names no project is refused.
 *
 * Everything else is refused: an agent's tool connection, whatever the agent
 * (sandboxed, public or any other), since its call carries no session or turn
 * the gateway could check (`agents/tools/gateway.ts`); a local runtime
 * capability; the runtime's own backend client; and a request with no
 * connection. An agent equivalent would be a tool that checks its turn
 * (`agents/tools/inside-turn.ts`) before it reads.
 */

import { appConnectionOf } from "../../apps/permissions/index.js";
import { isOperatorCaller } from "../../gateway/server-methods/agent-config-writer.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";

export type RecordsCaller = { kind: "operator" } | { kind: "app"; projectId: string | null };

export const RECORDS_CALLER_REFUSED =
  "arc.records.list answers only the operator's own connection or an Arc app: it reads files on the host.";
/** What a project's app is told for a chat it may not read, whether the chat is unknown or another project's. */
export const RECORDS_APP_OTHER_PROJECT =
  "This app cannot read that chat's records: the chat is not known here, or it belongs to another project.";

/** The caller as this method sees it, or null for one it never answers. */
export function recordsCallerOf(client: GatewayClient | null | undefined): RecordsCaller | null {
  // An app's connection is never the operator's (`isOperatorCaller`), so the app is looked for first.
  const app = appConnectionOf(client);
  if (app) {
    if (app.source === "arc") {
      return { kind: "app", projectId: null };
    }
    return app.projectId ? { kind: "app", projectId: app.projectId } : null;
  }
  return isOperatorCaller(client) ? { kind: "operator" } : null;
}

export type ChatAccess = "read" | "refused" | "unknown";

/**
 * What this caller may do with a chat. A project's app is answered `refused` for a chat that is not its own
 * project's AND for one the catalogue does not hold, the same words for both, so it cannot tell which chats exist
 * in other projects. The operator and the installation's own app see every chat (as `arc.tree` shows them), so for
 * them an unknown chat is `unknown`.
 */
export function chatAccess(caller: RecordsCaller, chat: { known: boolean; projectId: string }): ChatAccess {
  if (caller.kind === "app" && caller.projectId !== null) {
    return chat.known && caller.projectId === chat.projectId ? "read" : "refused";
  }
  return chat.known ? "read" : "unknown";
}
