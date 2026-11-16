/**
 * What chose a chat's model, as the chat's model chip says it. The runtime
 * owns the answers (runtime/src/agents/routing/chosen-by.ts): the session's
 * own record on chat.activity and chat.history (`modelChosenBy`) for a pinned
 * chat, and routing.test's `chosenBy` for one that follows routing. This copy
 * is pinned to the runtime's list by a parity test there, so it imports
 * nothing at run time; the words are in modelChosenByWords.ts.
 */
import type { RoutingPredicate } from "@/gateway/routing";

export const MODEL_CHOSEN_BY = [
  "you",
  "agent",
  "auto",
  "plan",
  "rule",
  "agent-models",
  "default-order",
  "chat-route",
  "fallback",
] as const;

export type ModelChosenBy =
  | { by: "you" }
  | { by: "agent" }
  | { by: "auto"; model?: string; route?: string }
  | { by: "plan"; from: string }
  | { by: "rule"; ruleId: string; when: RoutingPredicate[] }
  | { by: "agent-models" }
  | { by: "default-order" }
  | { by: "chat-route" }
  | { by: "fallback"; from: string };

/** An answer the runtime sent, or null for anything else. */
export function readModelChosenBy(value: unknown): ModelChosenBy | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const text = (key: string) => (typeof record[key] === "string" && record[key] ? (record[key] as string) : undefined);
  switch (record.by) {
    case "you":
    case "agent":
    case "agent-models":
    case "default-order":
    case "chat-route":
      return { by: record.by };
    case "auto": {
      const model = text("model");
      const route = text("route");
      return { by: "auto", ...(model ? { model } : {}), ...(route ? { route } : {}) };
    }
    case "plan":
    case "fallback": {
      const from = text("from");
      return from ? { by: record.by, from } : null;
    }
    case "rule": {
      const ruleId = text("ruleId");
      return ruleId && Array.isArray(record.when)
        ? { by: "rule", ruleId, when: record.when as RoutingPredicate[] }
        : null;
    }
    default:
      return null;
  }
}
