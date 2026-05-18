import { useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { ToolInfo } from "@/monitors/hooks";

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** All tools available in the system (plugin + built-in). */
  tools: ToolInfo[];
  /** Tools currently in the group template (checked but can't be individually removed -- they're the baseline). */
  groupTools: Set<string>;
  /** Tools currently explicitly added (operator alsoAllow). */
  addedTools: Set<string>;
  /** Tools currently explicitly denied (operator deny). */
  deniedTools: Set<string>;
  /**
   * Called when the operator confirms the picker. Receives the next full
   * operator alsoAllow + deny lists (relative to the group baseline).
   */
  onConfirm: (next: { alsoAllow: string[]; deny: string[] }) => void;
  /** Label describing where these tools apply -- e.g. "Jake -- Coder". */
  scopeLabel?: string;
  /** Mode: "allow" adds on top of the group, "deny" removes from the group. */
  mode: "allow" | "deny";
};

/**
 * Side drawer with a searchable, multi-select list of every tool in the
 * system. Operators can add tools on top of the group template (mode:
 * "allow") or remove tools from the group template (mode: "deny").
 *
 * The two modes are rendered as separate drawer sessions so the UI is
 * narrow and focused -- picking what to add is a different task from
 * picking what to remove.
 */
export function ToolPickerDrawer(props: Props) {
  const [query, setQuery] = useState("");

  // Reset query each time the drawer opens so we don't carry state across.
  const handleOpenChange = (next: boolean) => {
    if (next) setQuery("");
    props.onOpenChange(next);
  };

  // Working selection: starts from the current allow/deny sets.
  const initial = useMemo(() => {
    if (props.mode === "allow") return new Set(props.addedTools);
    return new Set(props.deniedTools);
  }, [props.mode, props.addedTools, props.deniedTools]);

  const [selection, setSelection] = useState<Set<string>>(initial);

  // Snapshot `initial` at open-time. The parent recreates `addedTools`
  // on every render, which makes `initial` a fresh Set each pass — if
  // we used it directly as an effect dep, every checkbox click would
  // reset the selection (clicked tool untick'd) because the click
  // bubbles a parent re-render before our state commit.
  const initialRef = useRef(initial);
  initialRef.current = initial;
  useEffect(() => {
    if (props.open) setSelection(new Set(initialRef.current));
  }, [props.open]);

  const toggle = (name: string, checked: boolean) => {
    setSelection((prev) => {
      const next = new Set(prev);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return props.tools;
    const terms = q.split(/\s+/).filter(Boolean);
    return props.tools.filter((t) => {
      const haystack = `${t.name} ${t.label ?? ""} ${t.description}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [props.tools, query]);

  const title = props.mode === "allow" ? "Add tools" : "Remove tools";
  const description =
    props.mode === "allow"
      ? "Add tools on top of the group. These appear as 'Also allow' on the agent."
      : "Remove tools that are included by the group. These appear as 'Deny' on the agent.";

  const onApply = () => {
    const list = Array.from(selection).sort();
    if (props.mode === "allow") {
      props.onConfirm({ alsoAllow: list, deny: Array.from(props.deniedTools).sort() });
    } else {
      props.onConfirm({ alsoAllow: Array.from(props.addedTools).sort(), deny: list });
    }
    props.onOpenChange(false);
  };

  return (
    <Sheet open={props.open} onOpenChange={handleOpenChange}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">
        <SheetHeader className="border-b px-6 py-4">
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription>
            {description}
            {props.scopeLabel ? <span className="block text-xs opacity-70">for {props.scopeLabel}</span> : null}
          </SheetDescription>
        </SheetHeader>

        <div className="relative border-b px-6 py-3">
          <Search className="pointer-events-none absolute left-8 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            autoFocus
            placeholder="Search tools by name or description"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="pl-8"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="absolute right-8 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              aria-label="Clear search"
            >
              <X className="h-4 w-4" />
            </button>
          ) : null}
        </div>

        <div className="flex-1 overflow-y-auto px-2 py-2">
          {filtered.length === 0 ? (
            <div className="px-4 py-6 text-sm text-muted-foreground">No tools match.</div>
          ) : (
            <ul className="flex flex-col">
              {filtered.map((tool) => {
                const inGroup = props.groupTools.has(tool.name);
                const checked = selection.has(tool.name);
                // In "allow" mode, tools already in the group are redundant to add; grey them out but keep visible for context.
                // In "deny" mode, tools NOT in the group are nothing to remove; same treatment.
                const relevant = props.mode === "allow" ? !inGroup : inGroup;
                return (
                  <li key={tool.name}>
                    <label
                      className={cn(
                        "flex cursor-pointer items-start gap-3 rounded-xl px-4 py-3 hover:bg-muted/60",
                        !relevant && "opacity-50",
                      )}
                    >
                      <Checkbox
                        className="mt-1"
                        checked={checked}
                        onCheckedChange={(v) => toggle(tool.name, v === true)}
                        disabled={!relevant}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-sm font-medium">{tool.name}</span>
                          {tool.label && tool.label !== tool.name ? (
                            <span className="text-xs text-muted-foreground">{tool.label}</span>
                          ) : null}
                          <Badge
                            variant="outline"
                            className={cn(
                              "ml-auto text-[10px] uppercase tracking-wide",
                              tool.source === "plugin" ? "border-sky-300 text-[hsl(var(--status-running))] dark:text-[hsl(var(--status-running))]" : "border-amber-300 text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))]",
                            )}
                          >
                            {tool.source}
                          </Badge>
                          {inGroup ? (
                            <Badge variant="secondary" className="text-[10px]">in group</Badge>
                          ) : null}
                        </div>
                        <p className="mt-1 line-clamp-3 text-xs text-muted-foreground">
                          {tool.description || <em>no description</em>}
                        </p>
                      </div>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t px-6 py-4">
          <span className="text-xs text-muted-foreground">
            {selection.size} selected
          </span>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => handleOpenChange(false)}>Cancel</Button>
            <Button onClick={onApply}>Apply</Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
