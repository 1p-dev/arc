import { Sparkles } from "lucide-react";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { decisionModelReadiness } from "@/components/chat-home/notices/decision-model-readiness";

/**
 * Make a route an Auto pick: a chat it serves with no pinned model asks the
 * decision model once, from its first message, for its model and effort, and
 * pins the answer (runtime agents/auto-model). Offered only while a decision
 * model is ready, the readiness the new-chat notice and the chat picker read;
 * a route that already is one keeps its switch, so it can be turned off.
 */
export function AutoPickToggle(props: { on: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  const { purposes } = useModelPurposes();
  const ready = decisionModelReadiness(purposes?.purposes?.judgement) === "ready";
  if (!ready && !props.on) return null;
  return (
    <label className="flex items-start gap-2.5 rounded-lg border border-border px-3 py-2.5 text-sm" data-auto-pick-toggle>
      <input
        type="checkbox"
        className="mt-0.5 h-4 w-4 accent-primary"
        checked={props.on}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.checked)}
      />
      <span className="min-w-0">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          <Sparkles className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
          Auto pick
        </span>
        <span className="block text-xs text-muted-foreground">
          Your decision model reads each new chat's first message and picks its model and effort. Models listed below
          narrow its choice and serve until it picks; with none, it chooses among every eligible model.
          {!ready && " No decision model is ready, so chats run on routing's own answer for now."}
        </span>
      </span>
    </label>
  );
}
