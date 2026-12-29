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
  /**
   * Tools the agent's Player One profile grants (#729). A template names many of
   * them (`exec` and the rest of TOOLS_CODING reach a worker through
   * TOOLS_ANY_ACTIVE) but not all: `memory_search`, `cron`, `webhook`, `image`
   * and the sessions family appear in no template at all, on any group.
   * They are every bit as callable, so "deny" must offer
   * them; before #729 they were rendered at half opacity with the checkbox
   * disabled and no message, and could not be blocked through this UI at all.
   */
  profileTools: Set<string>;
  /** The profile's name, for the message on a tool that cannot be ticked. */
  profileLabel?: string | null;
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
 * "allow") or remove tools the agent can currently call (mode: "deny").
 *
 * The two modes are rendered as separate drawer sessions so the UI is
 * narrow and focused -- picking what to add is a different task from
 * picking what to remove.
 *
 * The two modes do NOT read the same candidate set, and that asymmetry is the
 * point (#729). "Allow" adds on top of the group template, so a tool already
 * in the template is redundant. "Deny" removes from what the agent can CALL,
 * which is the template PLUS the profile's core grant PLUS whatever the
 * operator has already added -- a strictly wider set. Reading the template for
 * both is what made `memory_search`, `cron`, `webhook`, `image` and the
 * sessions family unblockable through the intended UI.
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
      : "Remove tools this agent can currently call, whether they come from its group or its profile. These appear as 'Deny' on the agent.";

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
            {props.scopeLabel ? <span className="block text-xs">for {props.scopeLabel}</span> : null}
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
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setQuery("")}
              className="absolute right-7 top-1/2 h-8 w-8 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              aria-label="Clear search"
            >
              <X className="h-4 w-4" />
            </Button>
          ) : null}
        </div>

        <div className="flex-1 overflow-y-auto px-2 py-2">
          {filtered.length === 0 ? (
            <div className="px-4 py-6 text-sm text-muted-foreground">No tools match.</div>
          ) : (
            <ul className="flex flex-col">
              {filtered.map((tool) => {
                const inGroup = props.groupTools.has(tool.name);
                const inProfile = props.profileTools.has(tool.name);
                const alreadyAdded = props.addedTools.has(tool.name);
                const checked = selection.has(tool.name);
                // In "allow" mode, a tool already in the group is redundant to
                // add; grey it out but keep it visible for context.
                // In "deny" mode, the candidate set is what the agent can call:
                // the group template, the profile's core grant, and the
                // operator's own additions. A tool in none of those is nothing
                // to remove -- and it now SAYS so, rather than being silently
                // untickable (#729).
                const relevant =
                  props.mode === "allow" ? !inGroup : inGroup || inProfile || alreadyAdded;
                const reason = relevant
                  ? null
                  : props.mode === "allow"
                    ? "already included by the group"
                    : "not available to this agent's group or profile";
                return (
                  <li key={tool.name}>
                    {/* A tool with nothing to change is muted, never dimmed with
                        opacity, so its reason line stays readable. */}
                    <label
                      className={cn(
                        "flex items-start gap-3 rounded-xl px-4 py-3",
                        relevant ? "cursor-pointer transition-colors hover:bg-accent" : "cursor-default",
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
                          <span className={cn("font-mono text-sm font-medium", !relevant && "text-muted-foreground")}>{tool.name}</span>
                          {tool.label && tool.label !== tool.name ? (
                            <span className="text-xs text-muted-foreground">{tool.label}</span>
                          ) : null}
                          <Badge
                            variant="outline"
                            className={cn(
                              "ml-auto text-[10px] uppercase tracking-wide",
                              tool.source === "plugin"
                                ? "border-[hsl(var(--status-running)/0.4)] text-[hsl(var(--status-running))]"
                                : "border-[hsl(var(--status-warn)/0.4)] text-[hsl(var(--tone-warning-fg))]",
                            )}
                          >
                            {tool.source}
                          </Badge>
                          {inGroup ? (
                            <Badge variant="secondary" className="text-[10px]">in group</Badge>
                          ) : inProfile ? (
                            <Badge variant="secondary" className="text-[10px]" title={
                              props.profileLabel
                                ? `Granted by the ${props.profileLabel} profile`
                                : "Granted by this agent's profile"
                            }>in profile</Badge>
                          ) : null}
                        </div>
                        <p className="mt-1 line-clamp-3 text-xs text-muted-foreground">
                          {tool.description || <em>no description</em>}
                        </p>
                        {reason ? (
                          <p className="mt-1 text-[11px] italic text-muted-foreground/80">{reason}</p>
                        ) : null}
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
            <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={() => handleOpenChange(false)}>Cancel</Button>
            <Button size="sm" className="h-8 text-xs" onClick={onApply}>Apply</Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
