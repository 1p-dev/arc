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

type DrawnTodoCall = { list: string; renderKey: string };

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
    if (list.kind === "unnamed") calls.push({ list: "", renderKey });
    if (list.kind === "shown") calls.push({ list: list.name, renderKey });
  }
  drawnCallsByMessage.set(message, calls);
  return calls;
}

/** The newest call of each list the thread draws. An older call stays in the history and draws nothing. */
export function findLatestTodoCallRenderKeys(messages: readonly TodoRenderMessage[]): string[] {
  const newest = new Map<string, string>();
  for (const message of messages) {
    for (const call of drawnTodoCalls(message)) newest.set(call.list, call.renderKey);
  }
  return [...newest.values()];
}

/** The keys as one string, so a store selector can compare them by value. A key is JSON, so it holds no line break. */
export function joinTodoCallRenderKeys(keys: readonly string[]): string {
  return keys.join("\n");
}

export function splitTodoCallRenderKeys(joined: string): ReadonlySet<string> {
  return new Set(joined ? joined.split("\n") : []);
}
