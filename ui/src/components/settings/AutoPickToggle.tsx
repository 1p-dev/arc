import { useCallback, type ReactNode } from "react";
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
 * While no chat model is used automatically (`models.purposes` says
 * `auto.routable: false`), Auto has nothing to choose and does not start, so
 * the switch cannot be turned on, and one line says why. Ready, the line also says where Auto does not run: a
 * chat on a messaging channel and a scheduled job never ask it (the production sweep, surprise 4).
 *
 * The control is a native checkbox (`role="checkbox"`, `data-auto-pick-toggle`)
 * drawn as a switch: the input itself is visually hidden and a sibling track
 * and thumb, driven straight off `props.on`, carry the look, the off track in `--switch-off` as the shared Switch draws it. It
 * stays a checkbox, not the Radix Switch (a button), so its role, label and
 * keyboard behaviour do not change.
 *
 * `children` (the Default tab's Guidance for Auto) belong to the switch: they
 * open beneath it, inside the same panel, while it is on, and close with it.
 * Closed, they are inert, so focus and the accessibility tree skip them.
 */
export function AutoPickToggle(props: {
  on: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const { purposes } = useModelPurposes();
  const ready = decisionModelReadiness(purposes?.purposes?.judgement) === "ready";
  // Turning it on is what needs a model to choose; a route already on Auto can still be turned off.
  const nothingToChoose = purposes?.auto?.routable === false && !props.on;
  const disabled = props.disabled || nothingToChoose;
  // React 18 has no `inert` prop, so the attribute is set on the node, by a
  // callback ref: it runs when the panel mounts (readiness can arrive after
  // the first render) as well as whenever the switch moves.
  const more = useCallback((node: HTMLDivElement | null) => node?.toggleAttribute("inert", !props.on), [props.on]);
  if (!ready && !props.on) return null;
  return (
    <div className="rounded-xl bg-card shadow-surface" data-auto-pick-panel>
      {/* Only the switch row dims while saving: the guidance below autosaves mid-typing. */}
      <label
        className={cn(
          "flex items-center gap-3 px-4 py-3",
          disabled ? "cursor-not-allowed" : "cursor-pointer",
          disabled && "opacity-60",
        )}
        data-auto-pick-toggle
        data-auto-pick-unavailable={nothingToChoose || undefined}
      >
        <input
          type="checkbox"
          className="sr-only"
          checked={props.on}
          disabled={disabled}
          // A disabled box takes no change, whatever dispatches one.
          onChange={(e) => {
            if (!disabled) props.onChange(e.target.checked);
          }}
        />
        <span
          aria-hidden="true"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"
        >
          <Sparkles className="h-5 w-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-foreground">Auto pick</span>
          <span className="block text-xs text-muted-foreground">
            {nothingToChoose
              ? "No model is used automatically, so Auto has nothing to pick from."
              : ready
                ? "Your decision model reads the chat's first message and picks its model and effort. Chats on messaging channels and scheduled jobs don't ask it."
                : "No decision model is ready, so chats run on routing's own answer for now."}
          </span>
        </span>
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex h-6 w-11 shrink-0 items-center rounded-full border-2 border-transparent transition-colors",
            props.on ? "bg-primary" : "bg-[hsl(var(--switch-off))]",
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
      {props.children ? (
        <div
          ref={more}
          data-auto-pick-more
          aria-hidden={!props.on || undefined}
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
            props.on ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
          )}
        >
          <div className="min-h-0 overflow-hidden">
            <div className="px-4 pb-4">{props.children}</div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
