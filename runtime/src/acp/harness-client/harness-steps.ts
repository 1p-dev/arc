import { parseJsonInput } from "../../agents/tool-result-mask/harness-json.js";
import { boundHarnessText, scrubHarnessText } from "../../agents/tool-result-mask/harness-text.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { normalizeSessionKey } from "../../sessions/session-key-utils.js";
import { type ConversationTodoItem, isOpenTodo, MAX_TODO_TEXT, type TodoStatus } from "../../sessions/todo-items.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";

export type HarnessStepsState = { updatedAt: number; items: ConversationTodoItem[] };
const liveSteps = resolveGlobalMap<string, HarnessStepsState>(Symbol.for("player-one.acp.harness-steps.live"));
const livePending = resolveGlobalMap<string, object>(Symbol.for("player-one.acp.harness-steps.pending"));
const toStatus = (v: unknown): TodoStatus | undefined =>
  v === "done" ? "completed" : v === "pending" || v === "in_progress" || v === "failed" ? v : undefined;
export const readLiveHarnessSteps = (sessionKey: string) => liveSteps.get(normalizeSessionKey(sessionKey));
export function clearLiveHarnessSteps(sessionKey: string): void {
  const key = normalizeSessionKey(sessionKey);
  livePending.delete(key);
  liveSteps.delete(key);
}
/** Captures a harness's declared steps tool call after masking secrets; best-effort (never rejects) and clears on finish. */
export async function recordLiveHarnessSteps(
  plan: { sessionKey: string; definition: Pick<HarnessDefinition, "acp"> },
  update: unknown,
  secretValues?: (sessionKey: string) => Promise<readonly string[]>,
  now = Date.now,
): Promise<void> {
  const title = plan.definition.acp.stepsToolCall?.title;
  const u = update && typeof update === "object" ? (update as Record<string, unknown>) : undefined;
  const key = normalizeSessionKey(plan.sessionKey);
  const isCall = u?.sessionUpdate === "tool_call" || u?.sessionUpdate === "tool_call_update";
  if (!title || !key || !secretValues || !isCall || typeof u?.title !== "string" || u.title.trim() !== title) {
    return;
  }
  const raw = typeof u.rawInput === "string" ? parseJsonInput(u.rawInput) : u.rawInput;
  const steps = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { steps?: unknown }).steps : undefined;
  if (!Array.isArray(steps)) {
    return;
  }
  const parsed = steps.slice(0, 100).flatMap((entry) => {
    const rec = entry && typeof entry === "object" ? (entry as { title?: unknown; status?: unknown }) : undefined;
    const status = toStatus(rec?.status);
    return typeof rec?.title === "string" && status ? [{ title: rec.title, status }] : [];
  });
  if (!parsed.some(isOpenTodo)) {
    clearLiveHarnessSteps(key);
    return;
  }
  const token = {};
  livePending.set(key, token);
  try {
    const updatedAt = now();
    const values = await secretValues(plan.sessionKey);
    if (livePending.get(key) !== token) {
      return;
    }
    const items = parsed.flatMap((step, index) => {
      const clean = scrubHarnessText(boundHarnessText(step.title, MAX_TODO_TEXT), values).replace(/\s+/g, " ").trim();
      const text = clean.length > MAX_TODO_TEXT ? `${clean.slice(0, MAX_TODO_TEXT - 1)}…` : clean;
      return text ? [{ id: `h-${index}`, text, status: step.status }] : [];
    });
    liveSteps.delete(key);
    if (items.some(isOpenTodo)) {
      liveSteps.set(key, { updatedAt, items });
    }
  } catch {
  } finally {
    if (livePending.get(key) === token) {
      livePending.delete(key);
    }
  }
}
