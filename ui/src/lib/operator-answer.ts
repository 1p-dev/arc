import { MCP_CONTACT_CHANNEL } from "./remoteContacts";

/**
 * How an answered request says where its answer came from, in the Alerts
 * history: the channel, and who answered when the runtime recorded a name.
 *
 * A coding harness answers on the operator's behalf through `/mcp`, and the
 * runtime records it as `via: "mcp"` with the harness's own name
 * (`operator.respondToRequest`), so the operator can tell its answers from
 * their own: "MCP · Claude Code (laptop)".
 */
export function operatorAnswerSource(request: {
  answeredVia?: string;
  answeredFrom?: { displayName?: string };
}): string {
  const via = request.answeredVia?.trim();
  if (!via) return "—";
  const channel = via === MCP_CONTACT_CHANNEL ? "MCP" : via;
  const name = request.answeredFrom?.displayName?.trim();
  return name ? `${channel} · ${name}` : channel;
}
