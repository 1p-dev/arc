import { useEffect, useId, useLayoutEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";

import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import "@/components/ui-cards/styles/tokens.css";
import "@/components/ui-cards/styles/surfaces.css";
import { useGateway } from "@/gateway/hooks";
import "./todo-list.css";
import { TodoItems } from "./TodoItems";
import { parseTodoToolResult, type ConversationTodoState } from "./todo-state";

const EMPTY_STATE: ConversationTodoState = { revision: 0, updatedAt: null, items: [] };

export function TodoCard({
  result,
  isRunning,
  live = false,
  list,
  onConfirmedEmpty,
}: {
  result: unknown;
  isRunning: boolean;
  /** The agent is working in this chat: the current item's mark turns only then. */
  live?: boolean;
  /** The list's name, its title too. Absent for the chat's unnamed list. */
  list?: string;
  onConfirmedEmpty?: () => void;
}) {
  const gateway = useGateway();
  const { sessionKey } = useChatComposer();
  const titleId = useId();
  const seeded = useMemo(() => parseTodoToolResult(result), [result]);
  const [state, setState] = useState<ConversationTodoState>(seeded ?? EMPTY_STATE);
  const [loading, setLoading] = useState(Boolean(sessionKey));

  useEffect(() => {
    if (seeded) {
      setState((current) => seeded.revision >= current.revision ? seeded : current);
    }
  }, [seeded]);

  useEffect(() => {
    if (!sessionKey) return;
    let active = true;
    setLoading(true);
    void gateway
      .request("todo.get", list === undefined ? { sessionKey } : { sessionKey, list })
      .then((response) => {
        if (!active) return;
        const next = response.ok ? parseTodoToolResult(response.payload) : null;
        if (next) {
          setState((current) => next.revision >= current.revision ? next : current);
        }
        setLoading(false);
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [gateway, sessionKey, list]);

  const completed = state.items.filter((item) => item.status === "completed").length;
  const awaitingCurrentState = state.items.length === 0 && (loading || isRunning);
  const confirmedEmpty = state.items.length === 0 && !loading && !isRunning;

  useLayoutEffect(() => {
    if (confirmedEmpty) onConfirmedEmpty?.();
  }, [confirmedEmpty, onConfirmedEmpty]);

  if (confirmedEmpty) return null;

  // No box: the list is a part of the reply, its title a line at the reply's size (todo-list.css).
  return (
    <div className="ui-card todo-list" aria-busy={loading || isRunning}>
      <div className="todo-head text-base">
        <div className="min-w-0">
          <p id={titleId} className="todo-title">{list ?? "To-do"}</p>
          <p className="todo-sub text-sm">
            {awaitingCurrentState
              ? "Loading"
              : `${completed}/${state.items.length} done`}
          </p>
        </div>
        {(loading || isRunning) && (
          <span className="todo-spinner" aria-hidden="true">
            <span className="flex animate-spin">
              <Loader2 className="h-4 w-4" />
            </span>
          </span>
        )}
      </div>

      {state.items.length > 0 && <TodoItems items={state.items} live={live} labelledBy={titleId} />}
    </div>
  );
}
