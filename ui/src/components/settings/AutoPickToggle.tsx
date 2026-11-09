import { Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { decisionModelReadiness } from "@/components/chat-home/notices/decision-model-readiness";

/**
 * Make a route an Auto pick: a chat it serves with no pinned model asks the
 * decision model once, from its first message, for its model and effort, and
 * pins the answer (runtime agents/auto-model). Offered only while a decision
 * model is ready, the readiness the new-chat notice and the chat picker read;
 * a route that already is one keeps its switch, so it can be turned off.
 *
 * The control is a native checkbox (`role="checkbox"`, `data-auto-pick-toggle`)
 * drawn as a switch: the input itself is visually hidden and a sibling track
 * and thumb, driven straight off `props.on`, carry the look.
 */
export function AutoPickToggle(props: { on: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  const { purposes } = useModelPurposes();
  const ready = decisionModelReadiness(purposes?.purposes?.judgement) === "ready";
  if (!ready && !props.on) return null;
  return (
    <label
      className={cn(
        "flex items-center gap-3 rounded-xl bg-card px-4 py-3 shadow-surface",
        props.disabled && "opacity-60",
      )}
      data-auto-pick-toggle
    >
      <input
        type="checkbox"
        className="sr-only"
        checked={props.on}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.checked)}
      />
      <Sparkles className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-foreground">Auto pick</span>
        <span className="block text-xs text-muted-foreground">
          {ready
            ? "Your decision model reads the chat's first message and picks its model and effort."
            : "No decision model is ready, so chats run on routing's own answer for now."}
        </span>
      </span>
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex h-6 w-11 shrink-0 items-center rounded-full border-2 border-transparent transition-colors",
          props.on ? "bg-primary" : "bg-input",
        )}
      >
        <span
          className={cn(
            "block h-5 w-5 rounded-full bg-background shadow-lg transition-transform",
            props.on ? "translate-x-5" : "translate-x-0",
          )}
        />
      </span>
    </label>
  );
}
