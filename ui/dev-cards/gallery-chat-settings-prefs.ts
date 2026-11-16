/**
 * The chat settings gallery's stand-in for the instance's ui.prefs (`ui.prefs.get`, `ui.prefs.set`), over the shell
 * gallery's fake gateway, so the chat's text size (lib/chat-text-size.ts) is kept and read back as the app keeps it.
 * `?text=small|large` starts the gallery with that size stored, as an operator who chose it on another device would.
 * Nothing here ships; it sits outside the app's entry graph.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

export function installUiPrefs(gateway: GatewayClient, textSize: string | null): void {
  let prefs: Record<string, unknown> = textSize === "small" || textSize === "large" ? { "chat.textSize": textSize } : {};
  const original = gateway.request.bind(gateway);
  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });

  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "ui.prefs.get") return reply(method, { prefs });
    if (method === "ui.prefs.set") {
      const patch = (params.prefs ?? {}) as Record<string, unknown>;
      const next = { ...prefs };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      prefs = next;
      return reply(method, { prefs });
    }
    return original(method, params);
  };
}
