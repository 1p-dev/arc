import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { CheckCircle2, Circle, CircleDotDashed, ListTodo, Loader2, XCircle } from "lucide-react";

import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { Card } from "@/components/ui/card";
import { useGateway } from "@/gateway/hooks";
import { cn } from "@/lib/utils";
import {
  parseTodoToolResult,
  type ConversationTodoItem,
  type ConversationTodoState,
} from "./todo-state";

const EMPTY_STATE: ConversationTodoState = { revision: 0, updatedAt: null, items: [] };

function TodoStatusIcon({ status }: { status: ConversationTodoItem["status"] }) {
  if (status === "failed") {
    return <XCircle className="h-4 w-4 text-destructive" aria-hidden="true" />;
  }
  if (status === "completed") {
    return <CheckCircle2 className="h-4 w-4 text-muted-foreground" aria-hidden="true" />;
  }
  if (status === "in_progress") {
    return (
      <CircleDotDashed
        className="h-4 w-4 text-muted-foreground motion-safe:animate-[spin_6s_linear_infinite]"
        aria-hidden="true"
      />
    );
  }
  return <Circle className="h-4 w-4 text-muted-foreground" aria-hidden="true" />;
}

function todoStatusLabel(status: ConversationTodoItem["status"]): string {
  if (status === "in_progress") return "Active";
  if (status === "completed") return "Done";
  if (status === "failed") return "Failed";
  return "Pending";
}

export function TodoCard({
  result,
  isRunning,
  onConfirmedEmpty,
}: {
  result: unknown;
  isRunning: boolean;
  onConfirmedEmpty?: () => void;
}) {
  const gateway = useGateway();
  const { sessionKey } = useChatComposer();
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

  return (
    <Card className="my-3 overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <ListTodo className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="text-sm font-semibold">To-do</span>
          <span className="text-xs text-muted-foreground">
            {awaitingCurrentState
              ? "Loading"
              : `${completed}/${state.items.length} done`}
          </span>
        </div>
        {(loading || isRunning) && (
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
        )}
      </div>

      <div className="space-y-1 p-3">
        {state.items.map((item) => (
          <div
            key={item.id}
            aria-current={item.status === "in_progress" ? "step" : undefined}
            className={cn(
              "flex items-start gap-2 rounded-lg px-1 py-1",
              item.status === "in_progress" &&
                "-mx-3 rounded-none border-y border-primary/20 bg-primary/10 px-4",
            )}
          >
            <span className="flex h-8 w-4 shrink-0 items-center justify-center">
              <TodoStatusIcon status={item.status} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex min-h-8 items-center gap-2">
                <span
                  className={
                    item.status === "completed"
                      ? "min-w-0 flex-1 text-sm line-through text-muted-foreground"
                      : "min-w-0 flex-1 text-sm"
                  }
                >
                  {item.text}
                </span>
                <span
                  className={cn(
                    "shrink-0 text-xs text-muted-foreground",
                    item.status === "in_progress" &&
                      "rounded-full bg-primary/15 px-2 py-0.5 font-medium text-primary",
                    item.status === "failed" &&
                      "rounded-full bg-destructive/10 px-2 py-0.5 font-medium text-destructive",
                  )}
                >
                  {todoStatusLabel(item.status)}
                </span>
              </div>
              {item.status === "failed" && item.reason && (
                <p className="pb-1 text-xs text-destructive">{item.reason}</p>
              )}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}
