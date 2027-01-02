/**
 * Conversation-scoped TODO lists: the ordered checklist one session carries in
 * its session-store row (`todos`), and the named ones beside it (`todoLists`,
 * `todo-lists.ts`), read by the `todo` agent tool, the `todo.get` runtime
 * method behind the web card, and the channel renderers.
 *
 * Moved out of the plugin in plugin-migration chunk 14. The only change to the
 * bodies is the store path: the plugin restated it literally as
 * `<stateDir>/agents/<agentId>/sessions/sessions.json`, and it now goes through
 * `resolveStorePath`, the one resolver every other reader of that file uses
 * (the same collapse chunk 09 made for `session-skill-state.ts`).
 */
import { randomUUID } from "node:crypto";
import { type HarnessStepsState, readLiveHarnessSteps } from "../acp/harness-client/harness-steps.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { parseAgentIdFromKey } from "./session-files.js";
import {
  type ConversationTodoEditItem,
  type ConversationTodoItem,
  type ConversationTodoState,
  isOpenTodo,
  normaliseConversationTodoItems,
  parseConversationTodoState,
  renderConversationTodosMarkdown,
} from "./todo-items.js";
import {
  findTodoList,
  type NamedTodoList,
  parseTodoLists,
  summariseTodoLists,
  todoListForEdit,
  TodoListNotFoundError,
  type TodoListSummary,
  withTodoList,
} from "./todo-lists.js";

export {
  type ConversationTodoEditItem,
  type ConversationTodoItem,
  type ConversationTodoState,
  isOpenTodo,
  MAX_TODO_DETAIL,
  MAX_TODO_TEXT,
  normaliseConversationTodoItems,
  parseConversationTodoState,
  renderConversationTodosMarkdown,
  takeOpenTodos,
  TODO_STATUSES,
  TODO_TEXT_MARKERS,
  type TodoStatus,
  TodoValidationError,
  type WrittenTodoState,
} from "./todo-items.js";
export {
  MAX_TODO_LIST_NAME,
  MAX_TODO_LISTS,
  type NamedTodoList,
  summariseTodoLists,
  takeOpenTodoLists,
  TodoListLimitError,
  TodoListNotFoundError,
  type TodoListSummary,
} from "./todo-lists.js";

type TodoSessionEntry = {
  sessionId: string;
  updatedAt: number;
  todos?: unknown;
  todoLists?: unknown;
  [key: string]: unknown;
};

export type TodoSessionStore = {
  get(storePath: string, sessionKey: string): TodoSessionEntry | undefined;
  getManyFields?(
    targets: ReadonlyArray<{ storePath: string; sessionKey: string }>,
    fields: readonly ("todos" | "todoLists")[],
  ): Map<string, { todos?: unknown; todoLists?: unknown }>;
  update(
    storePath: string,
    sessionKey: string,
    update: (entry: TodoSessionEntry) => Promise<Partial<TodoSessionEntry> | null>,
  ): Promise<TodoSessionEntry | null>;
};

/** Compact progress summary of a conversation's active to-do list (counts only for hidden lists). */
export type SessionTodoSummary = {
  done: number;
  total: number;
  failed: number;
  currentText?: string;
  currentStatus?: "in_progress" | "pending";
  hidden: boolean;
  updatedAt: number | null;
};

type CandidateList = { hidden: boolean; updatedAt: number | null; items: ConversationTodoItem[]; order: number };

/** Picks the most recently updated list with an open step; returns counts only when hidden, or undefined if none. */
export function summariseSessionTodos(
  raw: { todos?: unknown; todoLists?: unknown } | undefined,
  harnessSteps?: HarnessStepsState,
): SessionTodoSummary | undefined {
  if (!raw) {
    return undefined;
  }
  const unnamed = parseConversationTodoState(raw.todos);
  const candidates: CandidateList[] = unnamed.items.some(isOpenTodo)
    ? [{ hidden: false, updatedAt: unnamed.updatedAt, items: unnamed.items, order: 0 }]
    : [];
  parseTodoLists(raw.todoLists).forEach((list, i) => {
    if (list.items.some(isOpenTodo)) {
      candidates.push({ hidden: list.hidden, updatedAt: list.updatedAt, items: list.items, order: i + 1 });
    }
  });
  if (harnessSteps?.items.some(isOpenTodo)) {
    candidates.push({ hidden: false, ...harnessSteps, order: -1 });
  }
  const chosen = candidates.toSorted(
    (a, b) =>
      (b.updatedAt ?? -1) - (a.updatedAt ?? -1) ||
      Number(a.order < 0) - Number(b.order < 0) ||
      Number(a.hidden) - Number(b.hidden) ||
      (a.order === 0 || b.order === 0 ? a.order - b.order : b.order - a.order),
  )[0];
  if (!chosen) {
    return undefined;
  }
  const base: SessionTodoSummary = {
    done: chosen.items.filter((i) => i.status === "completed").length,
    total: chosen.items.length,
    failed: chosen.items.filter((i) => i.status === "failed").length,
    hidden: chosen.hidden,
    updatedAt: chosen.updatedAt,
  };
  if (chosen.hidden) {
    return base;
  }
  const cur = chosen.items.find((i) => i.status === "in_progress") ?? chosen.items.find((i) => i.status === "pending");
  return cur
    ? { ...base, currentText: cur.text, currentStatus: cur.status === "in_progress" ? "in_progress" : "pending" }
    : base;
}

export class TodoSessionNotFoundError extends Error {}

/**
 * An edit named an item id the current list does not have, while ALSO passing
 * `expectedRevision` (#611).
 *
 * Two edits on mai passed mistyped ids with a revision and the tool returned
 * ok, adopting them as new items. `expectedRevision` is the caller stating that
 * it knows the current state; silently inventing an item it named defeats the
 * check, because an edit built against a stale or corrupted view then looks
 * exactly like a correct one. The ids are named: "an id does not exist" alone
 * leaves the caller to work out which of them it got wrong.
 */
export class TodoUnknownItemError extends Error {
  constructor(
    public readonly unknownIds: readonly string[],
    public readonly current: ConversationTodoState,
  ) {
    super(
      `This edit names TODO ids that are not in the current list: ${unknownIds.join(", ")}. ` +
        "It was sent with expectedRevision, so the ids should already exist. " +
        "Re-read the list and rebuild the edit, or omit the id to add a new item.",
    );
  }
}

export class TodoRevisionConflictError extends Error {
  constructor(public readonly current: ConversationTodoState) {
    super("The TODO list changed since it was last read.");
  }
}

/**
 * The state an edit leaves, checked against the list as it is inside the
 * store's lock: the unnamed list's rule and a named one's alike, so a revision
 * is only ever compared with the list the edit is for.
 */
function editedTodoState(
  current: ConversationTodoState,
  edit: {
    input: readonly ConversationTodoEditItem[];
    items: ConversationTodoItem[];
    expectedRevision?: number;
    now: number;
  },
): ConversationTodoState {
  if (edit.expectedRevision !== undefined && edit.expectedRevision !== current.revision) {
    throw new TodoRevisionConflictError(current);
  }
  // Only under expectedRevision, and only for ids the CALLER supplied:
  // an item with no id is a new one and is meant to get a generated id.
  if (edit.expectedRevision !== undefined) {
    const known = new Set(current.items.map((item) => item.id));
    const unknown = edit.input
      .filter((item): item is ConversationTodoEditItem => !!item && typeof item === "object")
      .map((item) => item.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new TodoUnknownItemError([...new Set(unknown)], current);
    }
  }
  return { revision: current.revision + 1, updatedAt: edit.now, items: edit.items };
}

function defaultStorePath(sessionKey: string, agentId?: string): string {
  const resolvedAgentId = agentId?.trim() || parseAgentIdFromKey(sessionKey) || "main";
  return resolveStorePath(undefined, { agentId: resolvedAgentId });
}

export function createTodoService(
  options: {
    store?: TodoSessionStore;
    resolveStorePath?: (sessionKey: string, agentId?: string) => string;
    now?: () => number;
    createId?: () => string;
  } = {},
) {
  const store = options.store ?? (SessionStore as unknown as TodoSessionStore);
  const resolveStorePath = options.resolveStorePath ?? defaultStorePath;
  const now = options.now ?? Date.now;
  const createId = options.createId ?? randomUUID;

  return {
    view(sessionKey: string, agentId?: string): ConversationTodoState {
      const entry = store.get(resolveStorePath(sessionKey, agentId), sessionKey);
      return parseConversationTodoState(entry?.todos);
    },

    /** The unnamed list and every named one, in one read. */
    viewAll(sessionKey: string, agentId?: string): { todos: ConversationTodoState; lists: NamedTodoList[] } {
      const entry = store.get(resolveStorePath(sessionKey, agentId), sessionKey);
      return { todos: parseConversationTodoState(entry?.todos), lists: parseTodoLists(entry?.todoLists) };
    },

    viewList(sessionKey: string, name: string, agentId?: string): NamedTodoList {
      const lists = parseTodoLists(store.get(resolveStorePath(sessionKey, agentId), sessionKey)?.todoLists);
      const found = findTodoList(lists, name);
      if (!found) {
        throw new TodoListNotFoundError(summariseTodoLists(lists));
      }
      return found;
    },

    async edit(
      sessionKey: string,
      input: readonly ConversationTodoEditItem[],
      options: { agentId?: string; expectedRevision?: number } = {},
    ): Promise<ConversationTodoState> {
      const items = normaliseConversationTodoItems(input, createId);
      let nextState: ConversationTodoState | null = null;
      const updated = await store.update(resolveStorePath(sessionKey, options.agentId), sessionKey, async (entry) => {
        nextState = editedTodoState(parseConversationTodoState(entry.todos), {
          input,
          items,
          expectedRevision: options.expectedRevision,
          now: now(),
        });
        return { todos: nextState };
      });
      if (!updated || !nextState) {
        throw new TodoSessionNotFoundError("The current conversation is not in the session store yet.");
      }
      return nextState;
    },

    /** Edit one named list, making it when it is new. Every other list is left as it is. */
    async editList(
      sessionKey: string,
      name: string,
      input: readonly ConversationTodoEditItem[],
      options: { agentId?: string; expectedRevision?: number; hidden?: boolean } = {},
    ): Promise<NamedTodoList> {
      const items = normaliseConversationTodoItems(input, createId);
      let nextList: NamedTodoList | null = null;
      const updated = await store.update(resolveStorePath(sessionKey, options.agentId), sessionKey, async (entry) => {
        const lists = parseTodoLists(entry.todoLists);
        const { expectedRevision, hidden } = options;
        const target = todoListForEdit(lists, { name, hidden, expectedRevision });
        // Checked against the list as it is stored: a refused edit answers with
        // it, and one that would have shown a hidden list has not shown it.
        const stored = findTodoList(lists, name) ?? target;
        const edited = editedTodoState(stored, { input, items, expectedRevision, now: now() });
        nextList = { name: target.name, hidden: target.hidden, ...edited };
        return { todoLists: withTodoList(lists, nextList) };
      });
      if (!updated || !nextList) {
        throw new TodoSessionNotFoundError("The current conversation is not in the session store yet.");
      }
      return nextList;
    },

    /** Summarise the active to-do list for many sessions in one store read. */
    summaryMany(sessionKeys: readonly string[]): Record<string, SessionTodoSummary> {
      const summaries: Record<string, SessionTodoSummary> = {};
      if (sessionKeys.length === 0) {
        return summaries;
      }
      const loaded = store.getManyFields
        ? store.getManyFields(
            sessionKeys.map((sessionKey) => ({ storePath: resolveStorePath(sessionKey), sessionKey })),
            ["todos", "todoLists"],
          )
        : null;
      for (const sessionKey of sessionKeys) {
        const raw = loaded ? loaded.get(sessionKey) : store.get(resolveStorePath(sessionKey), sessionKey);
        const summary = summariseSessionTodos(raw, readLiveHarnessSteps(sessionKey));
        if (summary) {
          summaries[sessionKey] = summary;
        }
      }
      return summaries;
    },
  };
}

export const todoService = createTodoService();

/** The unnamed list as a call returns it. `lists` is the index of the named ones, there only when there are any. */
export function todoResult(
  action: "view" | "edit",
  state: ConversationTodoState,
  lists: readonly TodoListSummary[] = [],
) {
  return {
    status: "ok" as const,
    action,
    ...state,
    markdown: renderConversationTodosMarkdown(state.items),
    ...(lists.length > 0 ? { lists } : {}),
  };
}

/**
 * A named list as a call returns it. A shown one has the unnamed list's shape
 * with its name. A hidden one sits a level down under `hiddenList`, with no
 * text to send: the phone apps draw any `todo` result that has `items` at the
 * top, or directly inside `details` or `result`, so this shape is what keeps a
 * hidden list off them.
 */
export function namedTodoResult(action: "view" | "edit", list: NamedTodoList) {
  const { name, hidden, revision, updatedAt, items } = list;
  if (hidden) {
    return { status: "ok" as const, action, hiddenList: { list: name, revision, updatedAt, items } };
  }
  return {
    status: "ok" as const,
    action,
    list: name,
    revision,
    updatedAt,
    items,
    markdown: renderConversationTodosMarkdown(items, name),
  };
}
