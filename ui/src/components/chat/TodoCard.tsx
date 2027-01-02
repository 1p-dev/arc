import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";

import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import "@/components/ui-cards/styles/tokens.css";
import "@/components/ui-cards/styles/surfaces.css";
import { useGateway } from "@/gateway/hooks";
import "./todo-list.css";
import { TodoItems } from "./TodoItems";
import { parseTodoToolResult, type ConversationTodoState } from "./todo-state";

const EMPTY_STATE: ConversationTodoState = { revision: 0, updatedAt: null, items: [] };

/** Why the list could not be read: the chat has none by that name that the person may see, or the read failed. */
type ReadProblem = "missing" | "failed";
/** What a read of the list came to. */
export type TodoListRead = "found" | ReadProblem;

/** Said of a list with a place of its own when there is nothing on it to draw. */
const NOTHING_TO_DRAW: Record<ReadProblem | "empty", string> = {
  empty: "Nothing on this list.",
  missing: "This is no longer here.",
  failed: "This list could not be loaded.",
};

export function TodoCard({
  result,
  isRunning,
  live = false,
  list,
  onConfirmedEmpty,
  onRead,
  standalone = false,
  action,
}: {
  result: unknown;
  isRunning: boolean;
  /** The agent is working in this chat: the current item's mark turns only then. */
  live?: boolean;
  /** The list's name, its title too. Absent for the chat's unnamed list. */
  list?: string;
  onConfirmedEmpty?: () => void;
  /** Told what each read of the list came to: `missing` when it was deleted, or is hidden from the person. */
  onRead?: (read: TodoListRead) => void;
  /** The list has a place of its own, outside the transcript: with nothing on it, it says so. In a reply it draws nothing. */
  standalone?: boolean;
  /** At the end of the title line: the icon that shows the list somewhere else. */
  action?: ReactNode;
}) {
  const gateway = useGateway();
  const { sessionKey } = useChatComposer();
  const titleId = useId();
  const seeded = useMemo(() => parseTodoToolResult(result), [result]);
  const [state, setState] = useState<ConversationTodoState>(seeded ?? EMPTY_STATE);
  const [loading, setLoading] = useState(Boolean(sessionKey));
  const [problem, setProblem] = useState<ReadProblem | null>(null);

  useEffect(() => {
    if (seeded) {
      setState((current) => seeded.revision >= current.revision ? seeded : current);
    }
  }, [seeded]);

  const read = useCallback(async (): Promise<ConversationTodoState | ReadProblem> => {
    try {
      const response = await gateway.request("todo.get", list === undefined ? { sessionKey } : { sessionKey, list });
      if (response.ok) return parseTodoToolResult(response.payload) ?? "failed";
      return (response.payload as { error?: unknown } | undefined)?.error === "todo_list_not_found" ? "missing" : "failed";
    } catch {
      return "failed";
    }
  }, [gateway, sessionKey, list]);
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  const take = useCallback((next: ConversationTodoState | ReadProblem) => {
    setProblem(typeof next === "string" ? next : null);
    onReadRef.current?.(typeof next === "string" ? next : "found");
    if (typeof next !== "string") setState((current) => next.revision >= current.revision ? next : current);
  }, []);

  useEffect(() => {
    if (!sessionKey) return;
    let active = true;
    setLoading(true);
    void read().then((next) => {
      if (!active) return;
      take(next);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [read, take, sessionKey]);

  // A list with a place of its own stays mounted through the agent's calls. One whose result did not reach the page is
  // caught up with when the turn ends or the connection is back, quietly: the list on screen is not loading.
  const wasLive = useRef(live);
  useEffect(() => {
    const turnEnded = wasLive.current && !live;
    wasLive.current = live;
    if (!standalone || !turnEnded || !sessionKey) return;
    let active = true;
    void read().then((next) => {
      if (active) take(next);
    });
    return () => {
      active = false;
    };
  }, [standalone, live, read, take, sessionKey]);
  useEffect(() => {
    if (!standalone || !sessionKey) return;
    let active = true;
    const off = gateway.onStatus?.((status) => {
      if (status !== "connected") return;
      void read().then((next) => {
        if (active) take(next);
      });
    });
    return () => {
      active = false;
      off?.();
    };
  }, [standalone, gateway, read, take, sessionKey]);

  const completed = state.items.filter((item) => item.status === "completed").length;
  const awaitingCurrentState = state.items.length === 0 && (loading || isRunning);
  const confirmedEmpty = state.items.length === 0 && !loading && !isRunning;

  useLayoutEffect(() => {
    if (confirmedEmpty) onConfirmedEmpty?.();
  }, [confirmedEmpty, onConfirmedEmpty]);

  if (confirmedEmpty && !standalone) return null;
  const busy = loading || isRunning;

  // No box: the list is a part of the reply, its title a line at the reply's size (todo-list.css).
  return (
    <div className="ui-card todo-list" aria-busy={busy}>
      <div className="todo-head text-base">
        <div className="min-w-0">
          <p id={titleId} className="todo-title">{list ?? "To-do"}</p>
          <p className="todo-sub text-sm">
            {awaitingCurrentState
              ? "Loading"
              : confirmedEmpty
                ? NOTHING_TO_DRAW[problem ?? "empty"]
                : `${completed}/${state.items.length} done`}
          </p>
        </div>
        {(busy || action) && (
          <div className="todo-head-end">
            {busy && (
              <span className="todo-spinner" aria-hidden="true">
                <span className="flex animate-spin">
                  <Loader2 className="h-4 w-4" />
                </span>
              </span>
            )}
            {action}
          </div>
        )}
      </div>

      {state.items.length > 0 && <TodoItems items={state.items} live={live} labelledBy={titleId} />}
    </div>
  );
}
