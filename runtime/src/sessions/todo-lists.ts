/**
 * The named TODO lists a conversation keeps beside its unnamed one, each with
 * its own items and revision, and each shown to the person or hidden from them.
 * Pure: they live on the session row as `todoLists`, which `todos.ts` reads and
 * writes.
 *
 * Hidden means not drawn: the mark keeps a list out of the chat, the phone apps
 * and the channels. It is not an access rule, and the row still holds the list.
 */
import {
  type ConversationTodoItem,
  type ConversationTodoState,
  isOpenTodo,
  parseConversationTodoState,
  takeOpenTodos,
  TodoValidationError,
} from "./todo-items.js";

export const MAX_TODO_LISTS = 10;
export const MAX_TODO_LIST_NAME = 40;

export type NamedTodoList = ConversationTodoState & {
  /** As it was first written; a later call may spell it with another case or spacing. */
  name: string;
  hidden: boolean;
};

/** One line of the index a view of the unnamed list gives. */
export type TodoListSummary = { list: string; hidden: boolean; open: number; revision: number };

/** A named list was asked for and the conversation has none of that name. */
export class TodoListNotFoundError extends Error {
  constructor(public readonly lists: readonly TodoListSummary[]) {
    super("This conversation has no TODO list of that name. An edit without expectedRevision makes it.");
  }
}

/** A new name when the conversation already has as many lists as it may. */
export class TodoListLimitError extends Error {
  constructor(public readonly lists: readonly TodoListSummary[]) {
    super(
      `A conversation can have at most ${MAX_TODO_LISTS} named TODO lists. Use one of the names in lists; ` +
        "a list with nothing left to do can take new items.",
    );
  }
}

/** The name as it is kept: one line, single spaces. */
export function normaliseTodoListName(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/g, " ");
}

function listKey(name: string): string {
  return normaliseTodoListName(name).toLowerCase();
}

export function checkedTodoListName(value: string): string {
  const name = normaliseTodoListName(value);
  if (!name) {
    throw new TodoValidationError("list needs a name. Leave it out to use the unnamed list.");
  }
  if (name.length > MAX_TODO_LIST_NAME) {
    throw new TodoValidationError(`list is ${name.length} characters; keep it to at most ${MAX_TODO_LIST_NAME}.`);
  }
  return name;
}

/**
 * The stored lists, read leniently like the unnamed one: an entry with no
 * usable name is dropped. A mark that cannot be read counts as hidden, so a
 * damaged row never puts an agent's own list in front of the person.
 */
export function parseTodoLists(value: unknown): NamedTodoList[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") {
      return [];
    }
    const raw = entry as Record<string, unknown>;
    const name = typeof raw.name === "string" ? normaliseTodoListName(raw.name) : "";
    if (!name || name.length > MAX_TODO_LIST_NAME || seen.has(listKey(name))) {
      return [];
    }
    seen.add(listKey(name));
    return [{ name, hidden: raw.hidden !== false, ...parseConversationTodoState(entry) }];
  });
}

export function findTodoList(lists: readonly NamedTodoList[], name: string): NamedTodoList | undefined {
  const key = listKey(name);
  return lists.find((list) => listKey(list.name) === key);
}

export function summariseTodoLists(lists: readonly NamedTodoList[]): TodoListSummary[] {
  return lists.map((list) => ({
    list: list.name,
    hidden: list.hidden,
    open: list.items.filter(isOpenTodo).length,
    revision: list.revision,
  }));
}

/**
 * The list an edit works on, before its items change: the one of that name with
 * its mark settled, or a new empty one. A hidden list stays hidden unless the
 * edit says otherwise, and a shown one cannot be hidden: the person has seen it.
 */
export function todoListForEdit(
  lists: readonly NamedTodoList[],
  edit: { name: string; hidden?: boolean; expectedRevision?: number },
): NamedTodoList {
  const name = checkedTodoListName(edit.name);
  const existing = findTodoList(lists, name);
  if (!existing) {
    // A revision is a claim to have read the list, so a name that is not there
    // is a misspelling. Taken as a new list, it would be a shown one.
    if (edit.expectedRevision !== undefined && edit.expectedRevision !== 0) {
      throw new TodoListNotFoundError(summariseTodoLists(lists));
    }
    if (lists.length >= MAX_TODO_LISTS) {
      throw new TodoListLimitError(summariseTodoLists(lists));
    }
    return { name, hidden: edit.hidden === true, revision: 0, updatedAt: null, items: [] };
  }
  if (edit.hidden === true && !existing.hidden) {
    throw new TodoValidationError(
      `The list ${JSON.stringify(existing.name)} is already shown to the person, so it can't be hidden. ` +
        "Make a new list with hidden: true, or clear this one with items: [].",
    );
  }
  return { ...existing, hidden: existing.hidden && edit.hidden !== false };
}

/** The lists with `next` in place of the one of its name, or added at the end. */
export function withTodoList(lists: readonly NamedTodoList[], next: NamedTodoList): NamedTodoList[] {
  const key = listKey(next.name);
  return lists.some((list) => listKey(list.name) === key)
    ? lists.map((list) => (listKey(list.name) === key ? next : list))
    : [...lists, next];
}

/**
 * `takeOpenTodos` for the named lists: each list's open items go to the new
 * session under the same name and mark, and the old session keeps the rest.
 * Undefined lists when nothing is open, so nothing is written.
 */
export function takeOpenTodoLists(
  stored: unknown,
  now: number,
): { moved: ConversationTodoItem[]; taken?: NamedTodoList[]; kept?: NamedTodoList[] } {
  const splits = parseTodoLists(stored).map((list) => ({ list, split: takeOpenTodos(list, now) }));
  const moved = splits.flatMap(({ split }) => split.moved);
  if (moved.length === 0) {
    return { moved };
  }
  return {
    moved,
    taken: splits.flatMap(({ list, split }) =>
      split.taken ? [{ name: list.name, hidden: list.hidden, ...split.taken }] : [],
    ),
    kept: splits.map(({ list, split }) =>
      split.kept ? { name: list.name, hidden: list.hidden, ...split.kept } : list,
    ),
  };
}
