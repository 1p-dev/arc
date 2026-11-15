/**
 * The chat settings gallery's stand-in for the Help panel's own conversation (`?help=1`, or `?help=empty` for one with
 * no messages yet): the real `SiteAssistPanel` opens beside the chat, mints its key as it does in the app
 * (`agent:main:aa:<uuid>`), and `chat.history.page` answers that key with one exchange, a question and a reply with a
 * list, so the panel's reply, the operator's words and its input can be measured at each text size
 * (e2e/chat-text-size.spec.ts). The chat sync asks the pager first and takes any answer it gives, so the legacy
 * `chat.history` is never asked. Every other key goes on to the stand-ins below. Nothing here ships; it sits outside
 * the app's entry graph.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

/** The shape of the key the Help panel mints for its conversation (SiteAssistContext's `ensureSessionKey`). */
const HELP_KEY = /^agent:main:aa:/;

function textRow(role: "user" | "assistant", id: string, seq: number, text: string): Record<string, unknown> {
  return {
    role,
    content: [{ type: "text", text }],
    timestamp: Date.now() - (3 - seq) * 60_000,
    ...(role === "assistant" ? { model: "claude-sonnet-5-5", provider: "anthropic" } : {}),
    __playerOne: { id, seq },
  };
}

/** What the panel puts after every message it sends (site-marker.ts), which the chat strips from the bubble. */
const SITE_MARKER =
  '<!-- site-context: {"path":"/admin/models","surface":"settings-models-default","title":"Default model chain","coverage":"full"} -->';

const ROWS = [
  textRow("user", "help-u-1", 1, `What does the fallback chain on this page do?\n\n${SITE_MARKER}`),
  textRow(
    "assistant",
    "help-a-1",
    2,
    [
      "When the first model in the chain cannot answer, the next one takes the turn, in the order the page shows.",
      "",
      "- A model that is signed out is skipped.",
      "- A model that hits its limit is tried again after a minute.",
    ].join("\n"),
  ),
];

export function installHelpChat(gateway: GatewayClient, scenario: "chat" | "empty"): void {
  const original = gateway.request.bind(gateway);
  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });

  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "chat.history.page" && HELP_KEY.test(String(params.sessionKey ?? ""))) {
      // One page holding the whole conversation, as the runtime's pager answers a short chat.
      const messages = scenario === "empty" ? [] : ROWS;
      const latestSeq = messages.length;
      return reply(method, {
        sessionId: "session-gallery-help",
        messages,
        hasMore: false,
        oldestSeq: latestSeq ? 1 : null,
        latestSeq,
        totalCount: latestSeq,
        lineage: "lineage-gallery-help",
        throughSeq: latestSeq,
        rev: `${latestSeq}:${latestSeq}`,
        resetRequired: false,
      });
    }
    return original(method, params);
  };
}
