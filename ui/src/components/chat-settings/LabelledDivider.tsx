import { cn } from "@/lib/utils";

type DataAttributes = { [name: `data-${string}`]: string | boolean | undefined };

/**
 * A labelled line in the chat settings modal: a hairline either side of its words, which say what changes past it. A
 * page's "Global settings" line is one (`GlobalSettingsDivider`), and so is the side menu's line over All chats, where
 * the list goes from this chat's settings to those for every chat (Frank, 2026-11-16: "make a single list with a
 * divider showing the change"). The hairline is `--divider` (a step past `--border`, which is 1.1:1 on the dark
 * modal and vanished) with rounded ends; the words are the section titles' small muted type. A separator to assistive
 * technology, named by its words; the line's two halves are drawing only.
 */
export function LabelledDivider({ label, className, ...data }: { label: string; className?: string } & DataAttributes) {
  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      {...data}
      className={cn("flex items-center gap-3", className)}
    >
      <span aria-hidden="true" className="h-px flex-1 rounded-full bg-[hsl(var(--divider))]" />
      <span aria-hidden="true" className="text-xs font-medium leading-4 text-muted-foreground">
        {label}
      </span>
      <span aria-hidden="true" className="h-px flex-1 rounded-full bg-[hsl(var(--divider))]" />
    </div>
  );
}
