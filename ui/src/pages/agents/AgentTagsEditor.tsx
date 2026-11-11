import { useState } from "react";
import { Check, Loader2, Plus, Shield, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { isSystemAgentTag } from "@/lib/agent-project-policy";
import { cn } from "@/lib/utils";

/**
 * The agent's tags on its Info tab: removable chips and a dashed `+ Tag` that
 * opens the site's popover (floating tier, 14px corners, 32px rows), where a
 * tag is ticked on or off or a new one is named. System tags are locked.
 */
export function AgentTagsEditor({
  currentTags,
  allTags,
  saving,
  onAdd,
  onRemove,
}: {
  currentTags: string[];
  allTags: { tag: string; agentCount: number }[];
  saving: boolean;
  onAdd: (tag: string) => void;
  onRemove: (tag: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [newTag, setNewTag] = useState("");

  const closeCreate = () => {
    setShowCreate(false);
    setNewTag("");
  };
  const handleCreateAndAdd = () => {
    const trimmed = newTag.trim();
    if (!trimmed || isSystemAgentTag(trimmed)) return;
    onAdd(trimmed);
    closeCreate();
  };
  const selectableTags = allTags.filter((item) => !isSystemAgentTag(item.tag));

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {currentTags.map((tag) => (
        <span
          key={tag}
          className="inline-flex h-6 items-center gap-1 rounded-full bg-muted px-2.5 text-xs text-muted-foreground"
        >
          {tag}
          {isSystemAgentTag(tag) ? (
            <Shield className="h-3 w-3" aria-label="System tag is locked" />
          ) : (
            <button
              type="button"
              onClick={() => onRemove(tag)}
              disabled={saving}
              className="rounded-full transition-colors hover:text-destructive disabled:text-muted-foreground/50"
              aria-label={`Remove ${tag} tag`}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </span>
      ))}

      <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) closeCreate(); }}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={saving}
            className="inline-flex h-6 items-center gap-1 rounded-full border border-dashed border-border px-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground disabled:text-muted-foreground/50"
          >
            {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
            Tag
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-56 p-1.5">
          <div className="max-h-56 overflow-auto">
            {selectableTags.length === 0 ? (
              <p className="px-2 py-2 text-sm text-muted-foreground">No tags yet</p>
            ) : null}
            {selectableTags.map((t) => {
              const isSelected = currentTags.includes(t.tag);
              return (
                <button
                  key={t.tag}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => (isSelected ? onRemove(t.tag) : onAdd(t.tag))}
                  className="flex h-8 w-full items-center gap-2 rounded-[9px] px-2 text-sm text-foreground transition-colors hover:bg-accent"
                >
                  <Check className={cn("h-4 w-4 shrink-0", isSelected ? "opacity-100" : "opacity-0")} aria-hidden="true" />
                  <span className="truncate">{t.tag}</span>
                  <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">{t.agentCount}</span>
                </button>
              );
            })}
          </div>
          <div className="mt-1.5 border-t border-border pt-1.5">
            {!showCreate ? (
              <button
                type="button"
                onClick={() => setShowCreate(true)}
                className="flex h-8 w-full items-center gap-2 rounded-[9px] px-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                New tag
              </button>
            ) : (
              <div className="flex items-center gap-1 px-0.5">
                <input
                  type="text"
                  value={newTag}
                  onChange={(e) => setNewTag(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newTag.trim()) handleCreateAndAdd();
                    if (e.key === "Escape") { e.stopPropagation(); closeCreate(); }
                  }}
                  placeholder="Tag name"
                  aria-label="New tag name"
                  className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-transparent px-2 text-sm text-foreground outline-none focus:border-ring"
                  autoFocus
                  disabled={saving}
                />
                <button
                  type="button"
                  onClick={handleCreateAndAdd}
                  disabled={saving || !newTag.trim() || isSystemAgentTag(newTag)}
                  aria-label="Add tag"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:text-muted-foreground/40"
                >
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                </button>
              </div>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
