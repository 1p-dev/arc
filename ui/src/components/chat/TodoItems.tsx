// The rows of a todo list: each item's mark, line, folded detail and failure reason. Drawn by the list in a reply
// (`TodoCard.tsx`) and by a step in the reply's log that opens to one (`ProgressLog.tsx`). Its parent carries the
// `.ui-card` root the tokens and rules live under.
import { useState } from "react";
import { CheckCircle2, ChevronDown, Circle, CircleDotDashed, XCircle } from "lucide-react";

import { SPRING_DETAIL } from "@/components/ui-cards/components/motion";
import { useHeightReveal } from "@/components/ui-cards/components/reveal";
import "@/components/ui-cards/styles/tokens.css";
import "@/components/ui-cards/styles/surfaces.css";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import "./todo-list.css";
import type { ConversationTodoItem } from "./todo-state";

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

export function TodoItems({
  items,
  live = false,
  labelledBy,
  label,
  textClass = "text-sm",
}: {
  items: readonly ConversationTodoItem[];
  /** The agent is working in this chat: the current item's mark turns only then. */
  live?: boolean;
  labelledBy?: string;
  label?: string;
  textClass?: string;
}) {
  return (
    // role="list": Safari drops a list's role from VoiceOver once its markers are styled away.
    <ul role="list" className="todo-items" aria-labelledby={labelledBy} aria-label={label}>
      {items.map((item) => (
        <li
          key={item.id}
          data-status={item.status}
          aria-current={item.status === "in_progress" ? "step" : undefined}
          className={cn("todo-item", textClass)}
        >
          <TodoMarks status={item.status} live={live} />
          <div className="todo-body">
            {item.detail ? <TodoFold item={item} detail={item.detail} /> : <TodoText item={item} />}
            {item.status === "failed" && item.reason && <p className="todo-note text-xs">{item.reason}</p>}
          </div>
        </li>
      ))}
    </ul>
  );
}
