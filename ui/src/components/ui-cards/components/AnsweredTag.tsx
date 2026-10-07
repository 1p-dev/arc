/**
 * PLACEHOLDER until the components-b lane merges (planning/ui-cards/BUILD.md S8).
 * The chat mount draws it under an answered card: the tag, and the small round
 * cross that reopens the card (DECISIONS 27) by sending `{ name: "reopen" }`
 * through `onAction`, the same path a press takes.
 */
import type { ComponentProps } from "./contract";

export type AnsweredTagProps = { text?: string; reopenable?: boolean };

export default function AnsweredTag({ text, reopenable, readOnly, onAction }: ComponentProps<AnsweredTagProps>) {
  return (
    <div data-view="AnsweredTag" role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
      <span>{typeof text === "string" && text ? text : "Answered"}</span>
      {reopenable && !readOnly ? (
        <button
          type="button"
          aria-label="Change answer"
          onClick={() => onAction({ name: "reopen" })}
          className="h-5 w-5 rounded-full border text-[10px] leading-none"
        >
          ×
        </button>
      ) : null}
    </div>
  );
}
