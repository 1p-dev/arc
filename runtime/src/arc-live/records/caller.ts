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
 *   project's chats, and one that names no project is refused.
 *
 * Everything else is refused: an agent's tool connection, whatever the agent
 * (sandboxed, public or any other), since its call carries no session or turn
 * the gateway could check (`agents/tools/gateway.ts`); a local runtime
 * capability; the runtime's own backend client; and a request with no
 * connection. An agent equivalent would be a tool that checks its turn
 * (`agents/tools/inside-turn.ts`) before it reads.
 */

import { appConnectionOf } from "../../apps/permissions/identity.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { isOperatorCaller } from "../../gateway/server-methods/agent-config-writer.js";

export type RecordsCaller = { kind: "operator" } | { kind: "app"; projectId: string | null };

export const RECORDS_CALLER_REFUSED =
  "arc.records.list answers only the operator's own connection or an Arc app: it reads files on the host.";
export const RECORDS_APP_OTHER_PROJECT =
  "This app belongs to another project, so it cannot read this project's records.";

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

/** Whether this caller may read the records of the chat's project. */
export function callerMayRead(caller: RecordsCaller, chatProjectId: string): boolean {
  return caller.kind === "operator" || caller.projectId === null || caller.projectId === chatProjectId;
}
