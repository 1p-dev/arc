import { useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { FormSheet, FormSheetFoot, type SheetGuard } from "@/components/FormSheet";
import { EMPTY_STATE_BUTTON_SIZE } from "@/components/ProjectScopedEmptyState";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { projectsMonitor } from "@/monitors/instances";
import { cn } from "@/lib/utils";
import { ConfirmationNeeded, type AddOutcome, type ExistingItem, type ExistingKind } from "./add-existing";

const NAMES = new Intl.ListFormat("en-GB", { type: "conjunction" });

/**
 * Add existing, for a page's empty state in a project with none of its items:
 * the button for the empty state's row and the sheet it opens, which the page
 * renders outside the empty state (adding fills the list, and the empty state
 * goes). `onAdded` is the page's own read again, where an event does not do it.
 */
export function useAddExisting(
  kind: ExistingKind,
  {
    makeWith,
    onAdded,
    returnFocus,
  }: {
    /** The page's own New button, which the list names when there is nothing to add yet. */
    makeWith?: string;
    onAdded?: () => void;
    returnFocus?: () => HTMLElement | null | undefined;
  } = {},
): { button: ReactNode; sheet: ReactNode } {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  return {
    button: (
      <Button ref={buttonRef} type="button" size={EMPTY_STATE_BUTTON_SIZE} variant="outline" onClick={() => setOpen(true)}>
        Add existing…
      </Button>
    ),
    sheet: (
      <FormSheet
        open={open}
        onOpenChange={setOpen}
        surface={`Add existing ${kind.many}`}
        returnFocus={() => buttonRef.current ?? returnFocus?.()}
      >
        {(guard) => <AddExistingForm kind={kind} makeWith={makeWith} guard={guard} onAdded={onAdded} onDone={() => setOpen(false)} />}
      </FormSheet>
    ),
  };
}

/**
 * Every item of the kind in every project, read without moving the project
 * selector. Each row is the item's name and its projects on one line, cut
 * with an ellipsis and whole in its title; an item already here, or one that
 * cannot be added on its own, is shown, says so, and has no tick. Adding makes
 * the kind's own call; a change the runtime asks to confirm is confirmed as
 * the Project page confirms it, and a refusal is shown in its words.
 */
function AddExistingForm({
  kind,
  makeWith,
  guard,
  onAdded,
  onDone,
}: {
  kind: ExistingKind;
  makeWith?: string;
  guard: MutableRefObject<SheetGuard>;
  onAdded?: () => void;
  onDone: () => void;
}) {
  const gateway = useGateway();
  const { scopeProjectId, selectedProject, projects } = useProject();
  const all = useQuery({
    queryKey: ["add-existing", kind.key],
    queryFn: () => kind.read(gateway, projects),
    gcTime: 0,
    retry: false,
  });
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<ConfirmationNeeded | null>(null);
  guard.current = { dirty: chosen.size > 0, saving };

  const projectName = selectedProject?.name ?? "this project";
  const names = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  const items = useMemo(() => all.data ?? [], [all.data]);
  const needle = query.trim().toLowerCase();
  const shown = needle ? items.filter((item) => item.name.toLowerCase().includes(needle)) : items;
  const here = (item: ExistingItem) => scopeProjectId !== undefined && item.projectIds.includes(scopeProjectId);

  const toggle = (id: string, on: boolean) =>
    setChosen((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const run = async (call: () => Promise<AddOutcome>, picked: ExistingItem[]) => {
    setSaving(true);
    setRefusal(null);
    try {
      const { refused } = await call();
      if (refused) {
        setRefusal(refused);
        return;
      }
      const words = picked.length > 3 ? `${picked.length} ${kind.many}` : NAMES.format(picked.map((item) => item.name));
      toast.success(`Added ${words} to ${projectName}`);
      onDone();
    } catch (cause) {
      if (cause instanceof ConfirmationNeeded) setConfirming(cause);
      else setRefusal(cause instanceof Error ? cause.message : `Could not add the ${kind.many}.`);
    } finally {
      // Some may have gone in before a refusal, so the page reads again either way.
      setSaving(false);
      await projectsMonitor.refresh().catch(() => undefined);
      onAdded?.();
    }
  };

  const add = () => {
    const picked = items.filter((item) => chosen.has(item.id) && !here(item) && !item.locked);
    if (!scopeProjectId || picked.length === 0 || saving) return;
    void run(() => kind.add(gateway, scopeProjectId, picked.map((item) => item.id)), picked);
  };

  return (
    <>
      <form onSubmit={(event) => { event.preventDefault(); add(); }} noValidate>
        <SheetHeader className="pr-8">
          <SheetTitle>Add existing {kind.many}</SheetTitle>
          <SheetDescription>
            Every {kind.one}, in every project. Choose the ones to add to {projectName}.{kind.note ? ` ${kind.note}` : ""}
          </SheetDescription>
        </SheetHeader>
        <div className="mt-6 space-y-4">
          {items.length > 0 ? (
            <ShellSearchField
              type="search"
              value={query}
              onChange={setQuery}
              // Enter here searches; it does not add what is ticked so far.
              onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
              placeholder={`Search ${kind.many}`}
              aria-label={`Search ${kind.many}`}
              className="w-full"
            />
          ) : null}
          {all.isPending ? (
            <div role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
              Loading {kind.many}...
            </div>
          ) : all.isError ? (
            <div className="space-y-3 py-6 text-center">
              <p className="text-sm text-muted-foreground">
                Could not load the {kind.many}{all.error instanceof Error ? `: ${all.error.message}` : "."}
              </p>
              <Button type="button" size="sm" variant="secondary" onClick={() => void all.refetch()}>Try again</Button>
            </div>
          ) : items.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              There are no {kind.many} in any project yet.{makeWith ? ` Make one with ${makeWith}.` : ""}
            </p>
          ) : shown.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">No {kind.many} match "{query.trim()}".</p>
          ) : (
            <ul aria-label={`${kind.many} in every project`} className={SECTION_LIST_CLASS}>
              {shown.map((item) => {
                const where = NAMES.format(item.projectIds.map((id) => names.get(id) ?? id));
                const mark = here(item) ? "In this project" : item.locked;
                // Shown, but not offered: no tick, and words saying why.
                const Row = mark ? "div" : "label";
                return (
                  <li key={item.id}>
                    <Row
                      data-add-existing-row={item.id}
                      className={cn(
                        "flex min-h-12 items-center gap-3 px-4 py-2 first:rounded-t-xl last:rounded-b-xl",
                        !mark && "cursor-pointer hover:bg-accent/50",
                      )}
                    >
                      {mark ? (
                        <span aria-hidden className="h-4 w-4 shrink-0" />
                      ) : (
                        <Checkbox
                          aria-label={item.name}
                          checked={chosen.has(item.id)}
                          disabled={saving}
                          onCheckedChange={(checked) => toggle(item.id, checked === true)}
                        />
                      )}
                      <span className="flex min-w-0 flex-1 items-baseline gap-2">
                        <span className="max-w-[60%] shrink-0 truncate text-sm font-medium text-foreground">{item.name}</span>
                        <span className="min-w-0 truncate text-xs text-muted-foreground" title={where}>{where}</span>
                      </span>
                      {mark ? <span className="shrink-0 text-xs text-muted-foreground">{mark}</span> : null}
                    </Row>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <FormSheetFoot
          refusal={refusal}
          saving={saving}
          canSave={chosen.size > 0}
          saveLabel={chosen.size > 1 ? `Add ${chosen.size} ${kind.many}` : `Add ${kind.one}`}
          onCancel={onDone}
        />
      </form>
      <AlertDialog open={confirming !== null} onOpenChange={(next) => { if (!next) setConfirming(null); }}>
        <AlertDialogContent data-assist-surface="Confirm this project change">
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm this project change</AlertDialogTitle>
            <AlertDialogDescription>Review these warnings before updating the project.</AlertDialogDescription>
          </AlertDialogHeader>
          <ul className="space-y-2 text-sm text-muted-foreground">
            {confirming?.messages.map((message) => <li key={message}>{message}</li>)}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel className="min-h-11">Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="min-h-11"
              onClick={() => {
                const pending = confirming;
                setConfirming(null);
                const picked = items.filter((item) => chosen.has(item.id));
                if (pending) void run(pending.confirm, picked);
              }}
            >
              Confirm project change
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
