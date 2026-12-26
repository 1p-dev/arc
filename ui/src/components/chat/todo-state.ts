export type ConversationTodoStatus = "pending" | "in_progress" | "completed" | "failed";

export type ConversationTodoItem = {
  id: string;
  text: string;
  status: ConversationTodoStatus;
  /** The instructions behind the line, which the card keeps folded. */
  detail?: string;
  reason?: string;
};

export type ConversationTodoState = {
  revision: number;
  updatedAt: number | null;
  items: ConversationTodoItem[];
};

function unwrapToolResult(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return unwrapToolResult(JSON.parse(value));
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  if (Array.isArray(object.content)) {
    const text = object.content.find(
      (part): part is { type: string; text: string } =>
        Boolean(part) &&
        typeof part === "object" &&
        (part as Record<string, unknown>).type === "text" &&
        typeof (part as Record<string, unknown>).text === "string",
    )?.text;
    return text ? unwrapToolResult(text) : null;
  }
  return object;
}

export function parseTodoToolResult(value: unknown): ConversationTodoState | null {
  const unwrapped = unwrapToolResult(value);
  if (!unwrapped || typeof unwrapped !== "object") return null;
  const raw = unwrapped as Record<string, unknown>;
  if (raw.status !== undefined && raw.status !== "ok") return null;
  if (!Array.isArray(raw.items)) return null;

  const items: ConversationTodoItem[] = [];
  for (const item of raw.items) {
    if (!item || typeof item !== "object") return null;
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.id !== "string" ||
      typeof candidate.text !== "string" ||
      !["pending", "in_progress", "completed", "failed"].includes(String(candidate.status))
    ) {
      return null;
    }
    const reason =
      candidate.status === "failed" && typeof candidate.reason === "string"
        ? candidate.reason.trim()
        : "";
    if (candidate.status === "failed" && (!reason || reason.length > 1_000)) return null;
    // An item with no usable detail still draws, as a line with nothing to unfold.
    const detail = typeof candidate.detail === "string" ? candidate.detail.trim() : "";
    items.push({
      id: candidate.id,
      text: candidate.text,
      status: candidate.status as ConversationTodoStatus,
      ...(detail ? { detail } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  return {
    revision:
      typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
        ? raw.revision
        : 0,
    updatedAt:
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null,
    items,
  };
}

/** The list a `todo` call worked on, as far as the call and its result say. */
export type TodoCallList =
  | { kind: "unnamed" }
  | { kind: "shown"; name: string }
  | { kind: "hidden"; name: string; state: ConversationTodoState }
  /** A named list whose result has not said yet, or cannot say, that the person may see it. */
  | { kind: "unknown" };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** A hidden list sits a level down under `hiddenList`, in the result or in the list a refused edit answers with. */
function readHiddenList(result: Record<string, unknown> | null): TodoCallList | null {
  const hidden = result?.hiddenList ?? asRecord(result?.current)?.hiddenList;
  if (hidden === undefined) return null;
  const name = asRecord(hidden)?.list;
  const state = parseTodoToolResult(hidden);
  return typeof name === "string" && state ? { kind: "hidden", name, state } : { kind: "unknown" };
}

/**
 * Only the result says whether a named list is shown: the call need not repeat that the list is hidden. So a named
 * list is `unknown` until its result is in, and nothing draws for it before then.
 */
export function readTodoCallList(args: unknown, result: unknown): TodoCallList {
  const settled = asRecord(unwrapToolResult(result));
  const hidden = readHiddenList(settled);
  if (hidden) return hidden;
  if (settled?.status === "ok" && typeof settled.list === "string") return { kind: "shown", name: settled.list };
  const call = asRecord(args);
  // A viewer who joined while the call ran has neither its arguments nor, until the row lands, its result.
  if (result === "" && call?.action === undefined) return { kind: "unknown" };
  const named = call?.list;
  return named === undefined || named === null ? { kind: "unnamed" } : { kind: "unknown" };
}
