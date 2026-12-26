import { MCP_CONTACT_CHANNEL } from "./remoteContacts";

/** The channel an Arc app's answer is recorded on: the runtime's `ARC_APP_SOURCE_CHANNEL`, pinned by `operator-answer.test.ts`. */
export const ARC_APP_ANSWER_CHANNEL = "arc-app";

/**
 * How an answered request says where its answer came from, in the Alerts
 * history: the channel, and who answered when the runtime recorded a name.
 *
 * A coding harness answers on the operator's behalf through `/mcp`, and the
 * runtime records it as `via: "mcp"` with the harness's own name
 * (`operator.respondToRequest`), so the operator can tell its answers from
 * their own: "MCP · Claude Code (laptop)". An answer given in an Arc app is the
 * operator's own, recorded as `via: "arc-app"` with the app's title: "App · Live arc".
 */
export function operatorAnswerSource(request: {
  answeredVia?: string;
  answeredFrom?: { displayName?: string; person?: { id?: string; name?: string } };
}): string {
  const via = request.answeredVia?.trim();
  if (!via) return "—";
  const channel = via === MCP_CONTACT_CHANNEL ? "MCP" : via === ARC_APP_ANSWER_CHANNEL ? "App" : via;
  const name = request.answeredFrom?.displayName?.trim();
  const person = request.answeredFrom?.person?.name?.trim();
  const parts = [channel, name, person].filter(Boolean);
  return parts.join(" · ");
}
