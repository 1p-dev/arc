import { useEffect, useId, useLayoutEffect, useMemo, useState } from "react";
import { CheckCircle2, ChevronDown, Circle, CircleDotDashed, Loader2, XCircle } from "lucide-react";

import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { SPRING_DETAIL } from "@/components/ui-cards/components/motion";
import { useHeightReveal } from "@/components/ui-cards/components/reveal";
import "@/components/ui-cards/styles/tokens.css";
import "@/components/ui-cards/styles/surfaces.css";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useGateway } from "@/gateway/hooks";
import { cn } from "@/lib/utils";
import "./todo-list.css";
import {
  parseTodoToolResult,
  type ConversationTodoItem,
  type ConversationTodoState,
} from "./todo-state";

const EMPTY_STATE: ConversationTodoState = { revision: 0, updatedAt: null, items: [] };

/**
 * The row's marks, all four in one cell: the row's status shows one and a change crossfades
 * (todo-list.css). The in-progress mark turns only while the agent is working, so a settled
 * chat runs no loop.
 */
function TodoMarks({ status, live }: { status: ConversationTodoItem["status"]; live: boolean }) {
  return (
    <span className="todo-mark" aria-hidden="true">
      <span className="todo-mark-pending">
        <Circle className="h-4 w-4" />
      </span>
      <span
        className={cn(
          "todo-mark-active",
          status === "in_progress" && live && "motion-safe:animate-[spin_6s_linear_infinite]",
        )}
      >
        <CircleDotDashed className="h-4 w-4" />
      </span>
      <span className="todo-mark-done">
        <CheckCircle2 className="h-4 w-4" />
      </span>
      <span className="todo-mark-failed">
        <XCircle className="h-4 w-4" />
      </span>
    </span>
  );
}

function todoStatusLabel(status: ConversationTodoItem["status"]): string {
  if (status === "in_progress") return "Active";
  if (status === "completed") return "Done";
  if (status === "failed") return "Failed";
  return "Pending";
}

function TodoText({ item }: { item: ConversationTodoItem }) {
  return (
    <span className="todo-text">
      {item.text}
      <span className="sr-only">{`, ${todoStatusLabel(item.status)}`}</span>
    </span>
  );
}

/**
 * A line with detail: the line is the toggle and the detail folds under it, closed when the
 * card first draws, unfolding as a choice row's detail does (reveal.ts, SPRING_DETAIL).
 * Opening it reads; it writes nothing, so the card stays read-only.
 */
function TodoFold({ item, detail }: { item: ConversationTodoItem; detail: string }) {
  const [open, setOpen] = useState(false);
  const { box, inner, collapsed } = useHeightReveal(open, SPRING_DETAIL.visualDuration);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <button type="button" className="todo-toggle w-full">
          <TodoText item={item} />
          <span className="todo-chev" aria-hidden="true">
            <ChevronDown className="h-4 w-4" />
          </span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent forceMount asChild>
        <div ref={box} className="todo-detail" data-collapsed={collapsed ? "true" : undefined}>
          <div ref={inner} className="todo-detail-text text-xs">{detail}</div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function TodoCard({
  result,
  isRunning,
  live = false,
  onConfirmedEmpty,
}: {
  result: unknown;
  isRunning: boolean;
  /** The agent is working in this chat: the current item's mark turns only then. */
  live?: boolean;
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
      .request("todo.get", { sessionKey })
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
  }, [gateway, sessionKey]);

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
          <p id={titleId} className="todo-title">To-do</p>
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

      {state.items.length > 0 && (
        // role="list": Safari drops a list's role from VoiceOver once its markers are styled away.
        <ul role="list" className="todo-items" aria-labelledby={titleId}>
          {state.items.map((item) => (
            <li
              key={item.id}
              data-status={item.status}
              aria-current={item.status === "in_progress" ? "step" : undefined}
              className="todo-item text-sm"
            >
              <TodoMarks status={item.status} live={live} />
              <div className="todo-body">
                {item.detail ? <TodoFold item={item} detail={item.detail} /> : <TodoText item={item} />}
                {item.status === "failed" && item.reason && (
                  <p className="todo-note text-xs">{item.reason}</p>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
