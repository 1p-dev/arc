import { BookOpen, FileText, StickyNote, Wrench, X, type LucideIcon } from "lucide-react";
import { TOUCH_REACH } from "@/components/chat/model-picker/pickerStyles";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { PinnedItem } from "./pins-answer";
import { addedText, itemName, KIND_LABEL, sizeText, unreadableText } from "./pinned-words";

const KIND_ICON: Record<PinnedItem["kind"], LucideIcon> = {
  file: FileText,
  text: StickyNote,
  skill: BookOpen,
  tool: Wrench,
};

/**
 * One pinned item on the section's surface: its kind as an icon, a file by its path, a text by its first lines, a
 * skill or tool by its name; who added it and when; a "Before compaction" badge and toggle on files, texts and skills;
 * its size at the right (a tool has none, it counts towards nothing); and a remove button, left out in a read-only
 * chat. A file that could not be read says so in the warning's tone, since the agent gets a note in its place.
 */
export function PinnedItemRow({
  item,
  sessionKey,
  readOnly,
  busy,
  onTogglePreCompaction,
  onRemove,
}: {
  item: PinnedItem;
  sessionKey: string;
  readOnly: boolean;
  busy: boolean;
  onTogglePreCompaction: (item: PinnedItem, enabled: boolean) => void;
  onRemove: (item: PinnedItem) => void;
}) {
  const Icon = KIND_ICON[item.kind];
  const name = itemName(item);
  const showSize = item.bytes !== null && !item.unreadable;
  const canTrigger = item.kind !== "tool";
  const hasPreCompaction = canTrigger && item.triggers.includes("pre-compaction");
  return (
    <li
      data-pinned-item={item.id}
      data-pinned-kind={item.kind}
      className="flex min-w-0 items-start gap-3 px-5 py-3"
    >
      <Icon aria-label={KIND_LABEL[item.kind]} role="img" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        {item.kind === "text" ? (
          <p className="line-clamp-2 whitespace-pre-line break-words text-sm leading-5 text-foreground">{item.value}</p>
        ) : (
          <p className="break-all text-sm font-medium leading-5 text-foreground">{item.value}</p>
        )}
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className="text-xs leading-[18px] text-muted-foreground">{addedText(item, sessionKey)}</p>
          {hasPreCompaction ? (
            <Badge
              variant="info"
              data-pinned-trigger-badge="pre-compaction"
              className="px-2 py-0 text-[10px] font-medium leading-4"
            >
              Before compaction
            </Badge>
          ) : null}
        </div>
        {!readOnly && canTrigger ? (
          <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-xs leading-[18px] text-muted-foreground">
            <Switch
              size="sm"
              checked={hasPreCompaction}
              disabled={busy}
              aria-label={`Remind before compaction for ${name}`}
              data-pinned-row-trigger-toggle
              onCheckedChange={(checked) => {
                if (!busy) onTogglePreCompaction(item, checked);
              }}
            />
            <span>Remind before compaction</span>
          </label>
        ) : null}
        {item.unreadable ? (
          <p className="text-xs leading-[18px] text-[hsl(var(--tone-warning-fg))]">{unreadableText(item.unreadable)}</p>
        ) : null}
      </div>
      {showSize ? (
        <span data-pinned-size className="mt-0.5 shrink-0 text-xs tabular-nums leading-[18px] text-muted-foreground">
          {sizeText(item.bytes ?? 0)}
        </span>
      ) : null}
      {readOnly ? null : (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-pinned-remove
          // Not `disabled` while a change is in flight: focus stays on the button, and it greys with the muted tone.
          aria-disabled={busy || undefined}
          aria-label={`Remove ${name}`}
          title="Remove"
          onClick={() => {
            if (!busy) onRemove(item);
          }}
          className="relative -my-1.5 -mr-2 h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground"
        >
          <span aria-hidden className={cn(TOUCH_REACH, "-inset-1.5")} />
          <X aria-hidden className="h-4 w-4" />
        </Button>
      )}
    </li>
  );
}
