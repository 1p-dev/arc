import { Command as CommandPrimitive } from "cmdk";
import { ChevronRight } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAdminNavTree } from "@/components/nav/use-admin-nav-tree";
import { SHELL_KBD_CLASS } from "@/components/shell/ShellSearch";
import { SHELL_SEARCH_INPUT_CLASS, ShellSearchFrame } from "@/components/shell/ShellSearchField";
import { SHELL_SEARCH_TARGET_ATTR, shellSearchShortcutLabel } from "@/components/shell/useShellSearch";
import { Command, CommandItem, CommandList } from "@/components/ui/command";
import { searchAdminPages, type AdminSearchResult } from "@/lib/admin-search";
import { cn } from "@/lib/utils";
import { HUB_LABEL, HUB_WELL } from "./hub-classes";

export const ADMIN_SEARCH_PLACEHOLDER = "Search Admin…";

/**
 * The search at the top of the Admin Overview and every section's hub page
 * (operator, 2026-11-15: "quick access to any setting"): every page of the
 * Admin menu, in every section, found by its name, its section, its keywords
 * and its line (`lib/admin-search.ts`), from the same gated tree the menu
 * draws, so a page Advanced hides stays hidden.
 *
 * While a query is typed the results take the page's place (`children` is
 * hidden, not unmounted, so the tiles' live hints are not asked again), each
 * with its section and line. It is cmdk's combobox: the arrow keys move
 * through the results, Enter or a click opens one, Escape clears the query.
 * The field is the shell's search pill and Ctrl K's target on these pages
 * (useShellSearch); nothing focuses it on arrival.
 */
export function AdminMenuSearch({ children }: { children: ReactNode }) {
  const tree = useAdminNavTree();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [query, setQuery] = useState("");
  // The hubs share one component across their routes, so a query typed on one
  // is dropped on arriving at another.
  const [seenPath, setSeenPath] = useState(pathname);
  if (seenPath !== pathname) {
    setSeenPath(pathname);
    setQuery("");
  }
  const results = useMemo(() => searchAdminPages(query, tree), [query, tree]);
  const searching = query.trim().length > 0;
  const headingId = useId();

  const open = (result: AdminSearchResult) => {
    setQuery("");
    navigate(result.to);
  };

  return (
    <>
      <Command
        shouldFilter={false}
        // cmdk reads Ctrl K, N, P and J as arrows by default, which would take Ctrl K from the shell inside the field.
        vimBindings={false}
        label="Search Admin"
        data-admin-search=""
        className="h-auto gap-3 overflow-visible rounded-none bg-transparent text-foreground"
      >
        <ShellSearchFrame className="w-full">
          <CommandPrimitive.Input
            value={query}
            onValueChange={setQuery}
            placeholder={ADMIN_SEARCH_PLACEHOLDER}
            aria-keyshortcuts="Control+K Meta+K"
            enterKeyHint="go"
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !query) return;
              // Clearing is all Escape does here; nothing behind the field closes on the same press.
              event.preventDefault();
              event.stopPropagation();
              setQuery("");
            }}
            {...{ [SHELL_SEARCH_TARGET_ATTR]: "" }}
            className={SHELL_SEARCH_INPUT_CLASS}
          />
          {query ? null : (
            <kbd aria-hidden="true" className={cn(SHELL_KBD_CLASS, "relative z-[1] [@media(pointer:coarse)]:hidden")}>
              {shellSearchShortcutLabel()}
            </kbd>
          )}
        </ShellSearchFrame>
        <p role="status" className="sr-only">
          {searching ? resultsSentence(results.length) : ""}
        </p>
        {searching && results.length > 0 ? (
          <div className="mt-3 flex items-baseline gap-2">
            <h2 id={headingId} className={HUB_LABEL}>Results</h2>
            <span className="text-xs tabular-nums text-muted-foreground">{results.length}</span>
          </div>
        ) : null}
        <CommandList hidden={!searching || results.length === 0} aria-labelledby={headingId} className="max-h-none overflow-visible">
          {searching && results.length > 0 ? (
            <div className={`${HUB_WELL} flex flex-col gap-0.5 rounded-lg p-1.5`}>
              {results.map((result) => <ResultRow key={result.key} result={result} onOpen={open} />)}
            </div>
          ) : null}
        </CommandList>
        {searching && results.length === 0 ? (
          <p data-admin-search-none="" className="mt-3 text-sm text-muted-foreground">
            No Admin page matches “{query.trim()}”.
          </p>
        ) : null}
      </Command>
      <div className={searching ? "hidden" : "contents"}>{children}</div>
    </>
  );
}

function resultsSentence(count: number): string {
  if (count === 0) return "No Admin page matches.";
  return count === 1 ? "1 Admin page matches." : `${count} Admin pages match.`;
}

/** A result in the hub list's look: the page's icon, its name and section, its line. The current result is lifted. */
function ResultRow({ result, onOpen }: { result: AdminSearchResult; onOpen: (result: AdminSearchResult) => void }) {
  const Icon = result.icon;
  return (
    <CommandItem
      value={result.key}
      onSelect={() => onOpen(result)}
      data-admin-search-result={result.key}
      className={cn(
        "group min-h-[58px] cursor-pointer gap-3.5 rounded-[10px] px-3 py-2.5 text-foreground transition-[background-color,box-shadow] duration-150",
        "data-[selected='true']:bg-card data-[selected=true]:text-foreground data-[selected='true']:shadow-surface",
      )}
    >
      <span className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] bg-card text-sidebar-foreground group-data-[selected='true']:bg-[hsl(var(--tile-chip))]">
        <Icon className="h-[18px] w-[18px]" strokeWidth={2} aria-hidden="true" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-sm font-medium leading-snug">{result.label}</span>
          <span className="text-xs text-muted-foreground">{result.group || "Admin"}</span>
        </span>
        {result.description ? (
          <span className="text-pretty text-[13px] leading-snug text-muted-foreground">{result.description}</span>
        ) : null}
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={2} aria-hidden="true" />
    </CommandItem>
  );
}
