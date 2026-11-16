import { useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { FormSheet, FormSheetFoot, type SheetGuard } from "@/components/FormSheet";
import { EMPTY_STATE_BUTTON_SIZE } from "@/components/ProjectScopedEmptyState";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { projectsMonitor } from "@/monitors/instances";
import { cn } from "@/lib/utils";
import { QuestionDialog } from "./QuestionDialog";
import { ConfirmationNeeded, type AddOutcome, type ExistingItem, type ExistingKind, type Question, type ReadContext } from "./add-existing";

const NAMES = new Intl.ListFormat("en-GB", { type: "conjunction" });
/** How long typing rests before a search the runtime runs (jobs) is sent. */
const SERVER_SEARCH_REST_MS = 250;

/**
 * Add existing, for a page's empty state in a project with none of its items:
 * the button for the empty state's row and the sheet it opens. The page
 * renders the sheet once, outside the empty state and in every branch it
 * returns, so a list that reloads or fills does not take the sheet away.
 * `onAdded` is the page's own read again; `returnFocus` is where focus goes
 * when the button has gone (the page's header New, or its heading).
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

type Asking = { question: Question; proceed: () => void };

/**
 * Every item of the kind in every project, read without moving the project
 * selector. Each row is the item's name and its projects on one line, cut
 * with an ellipsis and whole in its title; an item already here, or one that
 * cannot be added on its own, is shown, says so, and has no tick. Adding asks
 * first where the kind says to (a job's move) and where the runtime asks, as
 * the Project page asks; afterwards the items are read again, what went in
 * leaves the selection, and every refusal is listed in the runtime's words.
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
  const [query, setQuery] = useState("");
  const [serverQuery, setServerQuery] = useState("");
  // One opening's reads share each project's members, so a search or a read after adding asks again only for the list.
  const context = useRef<ReadContext>({ search: "", memberships: new Map() });
  useEffect(() => {
    if (!kind.serverSearch) return;
    const timer = window.setTimeout(() => setServerQuery(query.trim()), SERVER_SEARCH_REST_MS);
    return () => window.clearTimeout(timer);
  }, [kind.serverSearch, query]);
  const all = useQuery({
    queryKey: ["add-existing", kind.key, serverQuery],
    queryFn: () => kind.read(gateway, projects, { ...context.current, search: serverQuery }),
    placeholderData: keepPreviousData,
    gcTime: 0,
    retry: false,
  });
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [refusals, setRefusals] = useState<string[]>([]);
  const [asking, setAsking] = useState<Asking | null>(null);
  guard.current = { dirty: chosen.size > 0, saving };

  const projectName = selectedProject?.name ?? "this project";
  const names = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  const nameOf = (id: string) => names.get(id) ?? id;
  const items = useMemo(() => all.data?.items ?? [], [all.data]);
  const unread = all.data?.unread ?? [];
  const total = all.data?.total;
  const needle = query.trim().toLowerCase();
  const shown = needle ? items.filter((item) => item.name.toLowerCase().includes(needle)) : items;
  const here = (item: ExistingItem) => scopeProjectId !== undefined && item.projectIds.includes(scopeProjectId);
  const pickable = (item: ExistingItem) => chosen.has(item.id) && !here(item) && !item.locked;
  const ticked = items.filter(pickable).length;

  const toggle = (id: string, on: boolean) =>
    setChosen((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const words = (picked: readonly ExistingItem[]) =>
    picked.length > 3 ? `${picked.length} ${kind.many}` : NAMES.format(picked.map((item) => item.name));

  const settle = (outcome: AddOutcome, picked: readonly ExistingItem[]) => {
    const added = picked.filter((item) => outcome.added.includes(item.id));
    if (added.length > 0) {
      const undo = outcome.undo;
      toast.success(`Added ${words(added)} to ${projectName}`, undo ? {
        action: {
          label: "Undo",
          onClick: () => void undo().then(
            () => { toast.success(`Moved ${words(added)} back`); void projectsMonitor.refresh().catch(() => undefined); onAdded?.(); },
            (cause: unknown) => toast.error(cause instanceof Error ? cause.message : "Could not move them back."),
          ),
        },
      } : undefined);
    }
    if (outcome.refused.length === 0) {
      onDone();
      return;
    }
    // Some went in and some did not: what went in leaves the selection, the list is read again, every refusal shows.
    setRefusals(outcome.refused);
    setChosen((current) => new Set([...current].filter((id) => !outcome.added.includes(id))));
    context.current.memberships.clear();
    void all.refetch();
  };

  const run = async (call: () => Promise<AddOutcome>, picked: readonly ExistingItem[]) => {
    setSaving(true);
    setRefusals([]);
    try {
      settle(await call(), picked);
    } catch (cause) {
      if (cause instanceof ConfirmationNeeded) setAsking({ question: cause.question, proceed: () => void run(cause.confirm, picked) });
      else setRefusals([cause instanceof Error ? cause.message : `Could not add the ${kind.many}.`]);
    } finally {
      setSaving(false);
      await projectsMonitor.refresh().catch(() => undefined);
      onAdded?.();
    }
  };

  const add = () => {
    const picked = items.filter(pickable);
    if (!scopeProjectId || picked.length === 0 || saving) return;
    const proceed = () => void run(() => kind.add(gateway, scopeProjectId, picked), picked);
    const question = kind.ask?.(picked, nameOf, scopeProjectId);
    if (question) setAsking({ question, proceed });
    else proceed();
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
          {items.length > 0 || query ? (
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
          {total !== undefined && total > items.length ? (
            <p className="text-xs text-muted-foreground">
              Showing the newest {items.length.toLocaleString("en-GB")} of {total.toLocaleString("en-GB")}. Search to find the others.
            </p>
          ) : null}
          {unread.length > 0 ? (
            <p className="text-xs text-muted-foreground" data-add-existing-unread>
              Could not read which {kind.many} are in {NAMES.format(unread.map(nameOf))}, so the lines below leave {unread.length === 1 ? "it" : "them"} out.
            </p>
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
          ) : items.length === 0 && !query ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              There are no {kind.many} in any project yet.{makeWith ? ` Make one with ${makeWith}.` : ""}
            </p>
          ) : shown.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">No {kind.many} match "{query.trim()}".</p>
          ) : (
            <ul aria-label={`${kind.many} in every project`} className={SECTION_LIST_CLASS}>
              {shown.map((item) => {
                const where = NAMES.format(item.projectIds.map(nameOf));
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
          refusal={refusals.length === 0 ? null : refusals.length === 1 ? refusals[0] : (
            <ul className="list-disc space-y-1 pl-4">{refusals.map((refusal, index) => <li key={index}>{refusal}</li>)}</ul>
          )}
          saving={saving}
          canSave={ticked > 0}
          saveLabel={ticked > 1 ? `Add ${ticked} ${kind.many}` : `Add ${kind.one}`}
          onCancel={onDone}
        />
      </form>
      <QuestionDialog
        question={asking?.question ?? null}
        onCancel={() => setAsking(null)}
        onConfirm={() => {
          const pending = asking;
          setAsking(null);
          pending?.proceed();
        }}
      />
    </>
  );
}
