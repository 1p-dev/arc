/**
 * The line between an All chats page's part for the chat's agent and the settings that reach every agent (Frank,
 * 2026-11-15: "instead of a switch on that modal, let's just put a dividing line --global settings--"): a hairline in
 * `--divider` (a step past `--border`, which is 1.1:1 on the dark modal and vanished) with rounded ends, its words in the middle in the section titles' small
 * muted type. A separator to assistive technology, named by its words; the line's two halves are drawing only.
 */
export function GlobalSettingsDivider({ label = "Global settings" }: { label?: string }) {
  return (
    <div role="separator" aria-orientation="horizontal" aria-label={label} data-global-settings-divider className="flex items-center gap-3">
      <span aria-hidden="true" className="h-px flex-1 rounded-full bg-[hsl(var(--divider))]" />
      <span aria-hidden="true" className="text-xs font-medium leading-4 text-muted-foreground">
        {label}
      </span>
      <span aria-hidden="true" className="h-px flex-1 rounded-full bg-[hsl(var(--divider))]" />
    </div>
  );
}
