/**
 * What a TODO list holds: its items and their statuses, how a stored list is
 * read back, how an edit's items are checked, and the list as text. Pure; the
 * session row it lives on is `todos.ts`'s.
 */
import { randomUUID } from "node:crypto";

export const TODO_STATUSES = ["pending", "in_progress", "completed", "failed"] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];
/**
 * The list as text, for a channel with no TODO card. The active item is `[>]`:
 * a line starting `[*]` is a progress note, which every channel delivery
 * removes (`infra/outbound/progress-notes.ts`), so an active item marked that
 * way vanished from the list it was in.
 */
export const TODO_TEXT_MARKERS: Readonly<Record<TodoStatus, string>> = {
  pending: "-",
  in_progress: ">",
  completed: "x",
  failed: "!",
};

/**
 * `text` is the short line the list shows; `detail` carries the instructions,
 * IDs and next steps behind it, which the web card keeps folded and the text
 * channels leave out.
 */
export type ConversationTodoItem = {
  id: string;
  text: string;
  status: TodoStatus;
  detail?: string;
  reason?: string;
};

export type ConversationTodoEditItem = {
  id?: string;
  text: string;
  status?: TodoStatus;
  detail?: string;
  reason?: string;
};

export type ConversationTodoState = {
  revision: number;
  updatedAt: number | null;
  items: ConversationTodoItem[];
};

export class TodoValidationError extends Error {}

const EMPTY_TODOS: ConversationTodoState = { revision: 0, updatedAt: null, items: [] };
const MAX_TODOS = 100;
export const MAX_TODO_TEXT = 120;
export const MAX_TODO_DETAIL = 2_000;
const MAX_TODO_REASON = 1_000;

function isTodoStatus(value: unknown): value is TodoStatus {
  return typeof value === "string" && TODO_STATUSES.includes(value as TodoStatus);
}

/** An item still to do: pending or in progress. A completed or failed one is the list's history. */
export function isOpenTodo(item: Pick<ConversationTodoItem, "status">): boolean {
  return item.status === "pending" || item.status === "in_progress";
}

/** A list as a write leaves it, stamped with when. */
export type WrittenTodoState = ConversationTodoState & { updatedAt: number };

/**
 * A list split for a session that takes another's position over (arc,
 * `agents/team-chat/label-takeover.ts`): the open items, as they stand, for
 * the new session's list, and the list the old session keeps, with only its
 * history left and its revision moved on, so an edit it makes from a stale
 * read is refused rather than putting the items back. Undefined lists for a
 * list with nothing open, so nothing is written.
 */
export function takeOpenTodos(
  stored: unknown,
  now: number,
): { moved: ConversationTodoItem[]; taken?: WrittenTodoState; kept?: WrittenTodoState } {
  const current = parseConversationTodoState(stored);
  const moved = current.items.filter(isOpenTodo);
  if (moved.length === 0) {
    return { moved };
  }
  return {
    moved,
    taken: { revision: 1, updatedAt: now, items: moved },
    kept: { revision: current.revision + 1, updatedAt: now, items: current.items.filter((item) => !isOpenTodo(item)) },
  };
}

/** Line breaks survive, since instructions are often steps; runs of spaces within a line do not. */
function normaliseDetail(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  return value
    .split(/\r?\n/)
    .map((line) => line.replace(/[^\S\n]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function parseConversationTodoState(value: unknown): ConversationTodoState {
  if (!value || typeof value !== "object") {
    return { ...EMPTY_TODOS, items: [] };
  }
  const raw = value as Record<string, unknown>;
  const items = Array.isArray(raw.items)
    ? raw.items.flatMap((item) => {
        if (!item || typeof item !== "object") {
          return [];
        }
        const candidate = item as Record<string, unknown>;
        if (typeof candidate.id !== "string" || typeof candidate.text !== "string" || !isTodoStatus(candidate.status)) {
          return [];
        }
        const reason =
          candidate.status === "failed" && typeof candidate.reason === "string" ? candidate.reason.trim() : "";
        if (candidate.status === "failed" && (!reason || reason.length > MAX_TODO_REASON)) {
          return [];
        }
        // A bad detail loses the detail, not the item.
        const detail = normaliseDetail(candidate.detail);
        return [
          {
            id: candidate.id,
            text: candidate.text,
            status: candidate.status,
            ...(detail && detail.length <= MAX_TODO_DETAIL ? { detail } : {}),
            ...(reason ? { reason } : {}),
          },
        ];
      })
    : [];
  return {
    revision:
      typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
    updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null,
    items,
  };
}

export function normaliseConversationTodoItems(
  input: readonly ConversationTodoEditItem[],
  createId: () => string = randomUUID,
): ConversationTodoItem[] {
  if (!Array.isArray(input)) {
    throw new TodoValidationError("items must be an array.");
  }
  if (input.length > MAX_TODOS) {
    throw new TodoValidationError(`A conversation can have at most ${MAX_TODOS} TODOs.`);
  }

  const usedIds = new Set<string>();
  return input.map((item, index) => {
    if (!item || typeof item !== "object") {
      throw new TodoValidationError(`TODO ${index + 1} must be an object.`);
    }
    const text = typeof item.text === "string" ? item.text.trim().replace(/\s+/g, " ") : "";
    if (!text) {
      throw new TodoValidationError(`TODO ${index + 1} needs text.`);
    }
    if (text.length > MAX_TODO_TEXT) {
      throw new TodoValidationError(
        `TODO ${index + 1} text is ${text.length} characters; keep it to a short line of at most ${MAX_TODO_TEXT} ` +
          "and put the instructions, IDs and next steps in detail.",
      );
    }
    if (item.detail !== undefined && typeof item.detail !== "string") {
      throw new TodoValidationError(`TODO ${index + 1} detail must be a string.`);
    }
    const detail = normaliseDetail(item.detail);
    if (detail.length > MAX_TODO_DETAIL) {
      throw new TodoValidationError(`TODO ${index + 1} detail exceeds ${MAX_TODO_DETAIL} characters.`);
    }
    const status = item.status ?? "pending";
    if (!isTodoStatus(status)) {
      throw new TodoValidationError(`TODO ${index + 1} has an invalid status. Use ${TODO_STATUSES.join(", ")}.`);
    }
    const reason =
      status === "failed" && typeof item.reason === "string" ? item.reason.trim().replace(/\s+/g, " ") : "";
    if (status === "failed" && !reason) {
      throw new TodoValidationError(`TODO ${index + 1} needs a failure reason.`);
    }
    if (reason.length > MAX_TODO_REASON) {
      throw new TodoValidationError(`TODO ${index + 1} failure reason exceeds ${MAX_TODO_REASON} characters.`);
    }

    const suppliedId = typeof item.id === "string" ? item.id.trim() : "";
    let id = suppliedId && suppliedId.length <= 128 && !usedIds.has(suppliedId) ? suppliedId : createId();
    while (usedIds.has(id)) {
      id = createId();
    }
    usedIds.add(id);
    return { id, text, status, ...(detail ? { detail } : {}), ...(reason ? { reason } : {}) };
  });
}

function escapeMarkdownText(value: string): string {
  return value.replace(/([\\[\]])/g, "\\$1");
}

/** The short lines only: a text channel has nowhere to fold an item's detail away. */
export function renderConversationTodosMarkdown(items: readonly ConversationTodoItem[], name?: string): string {
  if (name !== undefined) {
    return `**${escapeMarkdownText(name)}**\n${renderConversationTodosMarkdown(items)}`;
  }
  if (items.length === 0) {
    return "No TODOs.";
  }
  return items
    .map((item) => {
      const marker = TODO_TEXT_MARKERS[item.status];
      const reason = item.status === "failed" ? `\n    Reason: ${escapeMarkdownText(item.reason ?? "")}` : "";
      return `[${marker}] ${escapeMarkdownText(item.text)}${reason}`;
    })
    .join("\n");
}
