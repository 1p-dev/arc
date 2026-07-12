import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { ListTodo, Loader2, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { useGateway } from "@/gateway/hooks";
import {
  parseTodoToolResult,
  type ConversationTodoItem,
  type ConversationTodoState,
} from "./todo-state";

const TODO_CHANGED_EVENT = "easy:conversation-todos-changed";
const EMPTY_STATE: ConversationTodoState = { revision: 0, updatedAt: null, items: [] };

function publishTodoState(sessionKey: string, state: ConversationTodoState) {
  window.dispatchEvent(new CustomEvent(TODO_CHANGED_EVENT, { detail: { sessionKey, state } }));
}

export function TodoCard({ result, isRunning }: { result: unknown; isRunning: boolean }) {
  const gateway = useGateway();
  const { sessionKey } = useChatComposer();
  const seeded = useMemo(() => parseTodoToolResult(result), [result]);
  const [state, setState] = useState<ConversationTodoState>(seeded ?? EMPTY_STATE);
  const [loading, setLoading] = useState(!seeded);
  const [saving, setSaving] = useState(false);
  const [newText, setNewText] = useState("");

  useEffect(() => {
    if (seeded) setState(seeded);
  }, [seeded]);

  useEffect(() => {
    const handleChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionKey?: string; state?: unknown }>).detail;
      if (detail?.sessionKey !== sessionKey) return;
      const next = parseTodoToolResult(detail.state);
      if (next) setState(next);
    };
    window.addEventListener(TODO_CHANGED_EVENT, handleChanged);
    return () => window.removeEventListener(TODO_CHANGED_EVENT, handleChanged);
  }, [sessionKey]);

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
          setState(next);
          publishTodoState(sessionKey, next);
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

  const save = useCallback(
    async (items: ConversationTodoItem[]) => {
      if (!sessionKey || saving) return;
      setSaving(true);
      try {
        const response = await gateway.request("todo.edit", {
          sessionKey,
          expectedRevision: state.revision,
          items,
        });
        const payload = response.payload as Record<string, unknown> | undefined;
        const next = response.ok
          ? parseTodoToolResult(payload)
          : parseTodoToolResult(payload?.current);
        if (next) {
          setState(next);
          publishTodoState(sessionKey, next);
        }
        if (!response.ok) {
          const message =
            (typeof payload?.message === "string" && payload.message) ||
            response.error?.message ||
            "The TODO list could not be saved.";
          toast.error(message);
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "The TODO list could not be saved.");
      } finally {
        setSaving(false);
      }
    },
    [gateway, saving, sessionKey, state.revision],
  );

  const addTodo = (event: FormEvent) => {
    event.preventDefault();
    const text = newText.trim();
    if (!text) return;
    setNewText("");
    void save([...state.items, { id: crypto.randomUUID(), text, status: "pending" }]);
  };

  const completed = state.items.filter((item) => item.status === "completed").length;
  const busy = loading || saving || isRunning;

  return (
    <Card className="my-3 overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <ListTodo className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="text-sm font-semibold">To-do</span>
          <span className="text-xs text-muted-foreground">
            {state.items.length === 0 ? "Empty" : `${completed}/${state.items.length} done`}
          </span>
        </div>
        {busy && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />}
      </div>

      <div className="space-y-1 p-3">
        {!loading && state.items.length === 0 && (
          <p className="px-1 py-2 text-sm text-muted-foreground">No tasks in this conversation.</p>
        )}
        {state.items.map((item) => (
          <div
            key={`${item.id}:${state.revision}`}
            className="flex items-center gap-2 rounded-lg px-1 py-1"
          >
            <Checkbox
              checked={
                item.status === "in_progress" ? "indeterminate" : item.status === "completed"
              }
              disabled={saving}
              aria-label={`Mark ${item.text} ${item.status === "completed" ? "pending" : "complete"}`}
              onCheckedChange={(checked) => {
                void save(
                  state.items.map((candidate) =>
                    candidate.id === item.id
                      ? { ...candidate, status: checked === true ? "completed" : "pending" }
                      : candidate,
                  ),
                );
              }}
            />
            <Input
              defaultValue={item.text}
              disabled={saving}
              aria-label="Task text"
              className={
                item.status === "completed"
                  ? "h-8 flex-1 text-sm line-through text-muted-foreground"
                  : "h-8 flex-1 text-sm"
              }
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              onBlur={(event) => {
                const text = event.currentTarget.value.trim();
                if (!text || text === item.text) return;
                void save(
                  state.items.map((candidate) =>
                    candidate.id === item.id ? { ...candidate, text } : candidate,
                  ),
                );
              }}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={saving}
              className="h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive"
              aria-label={`Delete ${item.text}`}
              onClick={() => void save(state.items.filter((candidate) => candidate.id !== item.id))}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        ))}

        <form onSubmit={addTodo} className="flex items-center gap-2 px-1 pt-2">
          <Input
            value={newText}
            disabled={saving}
            maxLength={500}
            placeholder="Add a task"
            aria-label="New task"
            className="h-8 text-sm"
            onChange={(event) => setNewText(event.target.value)}
          />
          <Button
            type="submit"
            size="icon"
            variant="secondary"
            className="h-8 w-8 shrink-0"
            disabled={saving || !newText.trim()}
            aria-label="Add task"
          >
            <Plus className="h-4 w-4" />
          </Button>
        </form>
      </div>
    </Card>
  );
}
