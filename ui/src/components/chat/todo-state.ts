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
