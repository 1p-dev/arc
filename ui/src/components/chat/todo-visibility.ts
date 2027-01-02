import { readTodoCallList } from "./todo-state";

type TodoRenderMessage = {
  id: string;
  content: readonly unknown[];
};

type TodoToolCall = {
  type: "tool-call";
  toolName: "todo";
  toolCallId?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
};

function isTodoToolCall(value: unknown): value is TodoToolCall {
  if (!value || typeof value !== "object") return false;
  const part = value as Record<string, unknown>;
  return part.type === "tool-call" && part.toolName === "todo";
}

export function todoCallRenderKey(
  messageId: string,
  toolCallId: string | undefined,
  todoIndex: number,
): string {
  return JSON.stringify([
    messageId,
    toolCallId ? "id" : "index",
    toolCallId || todoIndex,
  ]);
}

/** `list` is "" for the unnamed list. */
type DrawnTodoCall = { list: string; renderKey: string; call: TodoToolCall };

/** Worked out once for a message as it is: the thread asks on every change to it, and a result is JSON to parse. */
const drawnCallsByMessage = new WeakMap<object, readonly DrawnTodoCall[]>();

/** The calls of a message whose list may be drawn: the unnamed list's, and a named one's once its result says so. */
function drawnTodoCalls(message: TodoRenderMessage): readonly DrawnTodoCall[] {
  const known = drawnCallsByMessage.get(message);
  if (known) return known;
  const calls: DrawnTodoCall[] = [];
  let todoIndex = 0;
  for (const part of message.content) {
    if (!isTodoToolCall(part)) continue;
    const renderKey = todoCallRenderKey(message.id, part.toolCallId, todoIndex);
    todoIndex += 1;
    const list = readTodoCallList(part.args, part.result);
    if (list.kind === "unnamed") calls.push({ list: "", renderKey, call: part });
    if (list.kind === "shown") calls.push({ list: list.name, renderKey, call: part });
  }
  drawnCallsByMessage.set(message, calls);
  return calls;
}

const NOTHING_MOVED: ReadonlyMap<string, string | undefined> = new Map();

/**
 * The newest call of each list the thread draws. An older call stays in the history and draws nothing.
 *
 * `moved` holds the lists shown outside the transcript, each with the id of the call it was moved from. Such a list
 * draws at that call alone, where its line stays: the newer calls post nothing. Where that call is not loaded, or is not
 * in this chat at all (a window's address says which it was), the line is at the list's oldest call here, which newer
 * calls do not move: a list shown elsewhere can always be brought back from the chat.
 */
export function findLatestTodoCallRenderKeys(
  messages: readonly TodoRenderMessage[],
  moved: ReadonlyMap<string, string | undefined> = NOTHING_MOVED,
): string[] {
  const drawn = new Map<string, string>();
  for (const message of messages) {
    for (const { list, renderKey, call } of drawnTodoCalls(message)) {
      const from = moved.get(list);
      if (from === undefined || call.toolCallId === from || !drawn.has(list)) drawn.set(list, renderKey);
    }
  }
  return [...drawn.values()];
}

/** The newest call of one list ("" is the unnamed one), or null when none is loaded. */
export function findLatestTodoCall(messages: readonly TodoRenderMessage[], list: string): TodoToolCall | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const own = drawnTodoCalls(messages[index]).filter((drawn) => drawn.list === list);
    if (own.length > 0) return own[own.length - 1].call;
  }
  return null;
}

/** The keys as one string, so a store selector can compare them by value. A key is JSON, so it holds no line break. */
export function joinTodoCallRenderKeys(keys: readonly string[]): string {
  return keys.join("\n");
}

export function splitTodoCallRenderKeys(joined: string): ReadonlySet<string> {
  return new Set(joined ? joined.split("\n") : []);
}
