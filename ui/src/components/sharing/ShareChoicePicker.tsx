/**
 * The Share dialog's two choices, side by side on a desktop and stacked on a
 * phone: a recessed track in the sidebar tone holding two flat tiles, the
 * chosen one lifted onto the surface tier (dev-skills/ui-surfaces, "a row of
 * large tiles"). Each tile says what it does in one plain line and where it
 * stands now. One tab stop; the arrow keys move between the two (Radix radio
 * group), with the site's own soft focus ring (`:focus-visible` in index.css).
 */

import { useId, type ReactNode, type Ref } from "react";
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { BookOpen, Users } from "lucide-react";
import { cn } from "@/lib/utils";
import { SHARE_CHOICE_WORDS, type ShareChoice, type ShareChoiceStatus } from "./share-choice-status";

const STATUS_DOT: Record<ShareChoiceStatus["tone"], string> = {
  off: "bg-muted-foreground/40",
  on: "bg-success",
  waiting: "bg-warning",
};

function ChoiceTile({
  value,
  icon,
  status,
  stop,
  selected,
  tileRef,
}: {
  value: ShareChoice;
  icon: ReactNode;
  status: ShareChoiceStatus;
  /** Stop sharing, drawn on the tile at the status line's right, beside the radio rather than in it. */
  stop?: ReactNode;
  selected: boolean;
  tileRef?: Ref<HTMLButtonElement>;
}) {
  const id = useId();
  const words = SHARE_CHOICE_WORDS[value];
  return (
    <div className="relative flex min-w-0">
      <RadioGroupPrimitive.Item
        ref={selected ? tileRef : undefined}
        value={value}
        data-share-choice={value}
        data-share-choice-selected={selected ? "" : undefined}
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-line ${id}-status`}
        className={cn(
          "flex min-w-0 flex-1 flex-col items-start gap-1 rounded-xl p-3 text-left transition-[background-color,box-shadow] duration-150",
          selected ? "bg-card shadow-surface" : "hover:bg-sidebar-accent",
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden
            className={cn(
              "flex h-6 w-6 shrink-0 items-center justify-center rounded-lg [&_svg]:h-3.5 [&_svg]:w-3.5",
              selected ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground",
            )}
          >
            {icon}
          </span>
          <span id={`${id}-title`} className="min-w-0 text-sm font-semibold text-foreground">
            {words.title}
          </span>
        </span>
        <span id={`${id}-line`} className="text-xs leading-4 text-muted-foreground">
          {words.line}
        </span>
        <span
          id={`${id}-status`}
          data-share-choice-status
          className={cn("mt-auto flex items-center gap-1.5 text-xs font-medium text-foreground", stop ? "min-h-8 pr-28" : "pt-1")}
        >
          <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full [corner-shape:round]", STATUS_DOT[status.tone])} />
          {status.text}
        </span>
      </RadioGroupPrimitive.Item>
      {stop ? <div className="absolute bottom-3 right-3">{stop}</div> : null}
    </div>
  );
}

export function ShareChoicePicker({
  value,
  onChange,
  copyStatus,
  agentsStatus,
  copyStop,
  agentsStop,
  selectedRef,
}: {
  value: ShareChoice;
  onChange: (choice: ShareChoice) => void;
  copyStatus: ShareChoiceStatus;
  agentsStatus: ShareChoiceStatus;
  /** Stop sharing for each choice, while it shares (`ShareStopSharing`). */
  copyStop?: ReactNode;
  agentsStop?: ReactNode;
  /** The chosen tile, for the dialog to put focus on when it opens. */
  selectedRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <RadioGroupPrimitive.Root
      value={value}
      onValueChange={(next) => onChange(next === "agents" ? "agents" : "copy")}
      aria-label="How to share"
      data-share-choices
      className="grid min-w-0 gap-1 rounded-2xl bg-sidebar p-1 sm:grid-cols-2"
    >
      <ChoiceTile value="copy" icon={<BookOpen />} status={copyStatus} stop={copyStop} selected={value === "copy"} tileRef={selectedRef} />
      <ChoiceTile value="agents" icon={<Users />} status={agentsStatus} stop={agentsStop} selected={value === "agents"} tileRef={selectedRef} />
    </RadioGroupPrimitive.Root>
  );
}
