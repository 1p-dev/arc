import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import {
  AlertCircle,
  Check,
  Loader2,
  Lock,
  Search,
} from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
import { Badge } from "@/components/ui/badge";
import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";
import {
  ContextConnectionsRequestError,
  type ContextConnectionInspectItem,
  type ContextConnectionInspectTotals,
  type ContextConnectionLinkPolicy,
  type ContextConnectionKind,
  type ContextConnectionMembershipFilter,
  type ContextConnectionsBulkUpdateRequest,
  type ContextConnectionsBulkUpdateResponse,
  type ContextConnectionsIssue,
  useContextConnectionsBulkMutation,
  useContextConnectionsEventRefresh,
  useContextConnectionsInspect,
} from "@/gateway/contextConnectionsApi";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { type ProjectKnowledgeSection } from "@/lib/project-routes";
import { cn } from "@/lib/utils";
import type { Project } from "@/monitors/projects";
import FoldSourcesPanel from "./FoldSourcesPanel";
import { FromProjectChip } from "./knowledge/FromProjectChip";
import { InheritedAccessSelect } from "./knowledge/InheritedAccessSelect";
import {
  inheritedOnlyFrom,
  isKnowledgeItem,
  isRemovedInherited,
  knowledgeAccessLabel,
  removedInheritedGroups,
  removedLinePosition,
  type KnowledgeInspectItem,
} from "./knowledge/inherited-row-options";
import { NotPassedOnChip, PassOnMenu } from "./knowledge/PassOnMenu";
import { usePassOnReceivers } from "./knowledge/pass-on";
import { RemovedInheritedLine } from "./knowledge/RemovedInheritedLine";
import { SearchModeSelect } from "./knowledge/SearchModeSelect";
import {
  type InheritanceActions,
  useInheritanceActions,
} from "./knowledge/useInheritanceActions";
import { ProjectListToolbar } from "./ProjectListToolbar";
import {
  ProjectSelectionActions,
  ProjectSelectionControls,
} from "./ProjectSelectionControls";
import {
  PROJECT_CONNECTION_COPY,
  PROJECT_CONNECTION_FILTERS,
} from "./project-connections-copy";

const PAGE_SIZE = 40;

const KNOWLEDGE_SECTIONS: Array<{
  id: ProjectKnowledgeSection;
  label: string;
}> = [
  { id: "memory-spaces", label: "Memory Spaces" },
  { id: "workspaces", label: "Workspaces" },
  { id: "fold-sources", label: "Fold Sources" },
];

type ProjectContextSection = "agents" | ProjectKnowledgeSection;

type MembershipRemoval = {
  request: ContextConnectionsBulkUpdateRequest;
  title: string;
  description: string;
  onApplied?: () => void;
};

type ServerConfirmation = {
  request: ContextConnectionsBulkUpdateRequest;
  issues: ContextConnectionsIssue[];
};

function useDebouncedValue(value: string, delayMs = 250): string {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value.trim()), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs, value]);

  return debounced;
}

function updateSelection(
  setter: Dispatch<SetStateAction<Set<string>>>,
  id: string,
  checked: boolean,
): void {
  setter((current) => {
    const next = new Set(current);
    if (checked) next.add(id);
    else next.delete(id);
    return next;
  });
}

/**
 * The membership badge. "Inherited" stays Global's word; a row from a project
 * above wears its "From <Project>" chip instead (FromProjectChip).
 */
function describeMembership(item: ContextConnectionInspectItem): string {
  if (item.membership === "inherited") return "Inherited";
  if (item.membership === "direct") return "In project";
  return "Available";
}

function describeItem(item: ContextConnectionInspectItem): string | null {
  if (item.description) return item.description;
  if (item.entityType === "memory") return `${item.audience} Memory Space`;
  if (item.entityType === "workspace") return item.workspaceKind;
  if (item.entityType === "source") return "Standalone Fold source";
  return item.sandboxed ? "Sandboxed agent" : null;
}

function flattenPages(
  pages: Array<{ items: ContextConnectionInspectItem[] }> | undefined,
): ContextConnectionInspectItem[] {
  const byId = new Map<string, ContextConnectionInspectItem>();
  for (const page of pages ?? []) {
    for (const item of page.items) byId.set(item.id, item);
  }
  return [...byId.values()];
}

const NO_PROJECTS: readonly Project[] = [];

export default function ProjectContextPanel({
  project,
  section,
  onSectionChange,
}: {
  project: Project;
  section: ProjectContextSection;
  onSectionChange: (section: ProjectKnowledgeSection) => void;
}) {
  const [lastResult, setLastResult] =
    useState<ContextConnectionsBulkUpdateResponse | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [membershipRemoval, setMembershipRemoval] =
    useState<MembershipRemoval | null>(null);
  const [serverConfirmation, setServerConfirmation] =
    useState<ServerConfirmation | null>(null);
  const [stateProjectId, setStateProjectId] = useState(project.id);
  const currentProjectIdRef = useRef(project.id);
  const { mutateAsync, isPending: mutationPending } =
    useContextConnectionsBulkMutation(project.id);

  if (stateProjectId !== project.id) {
    setStateProjectId(project.id);
    currentProjectIdRef.current = project.id;
    setLastResult(null);
    setPendingAction(null);
    setMembershipRemoval(null);
    setServerConfirmation(null);
  }

  // The tree decides which changes elsewhere reach this page: a project above
  // or below it changing is a change here. Outside the provider, only changes
  // naming this project do.
  const projects = useProjectOptional()?.projects;
  useContextConnectionsEventRefresh(project.id, projects ?? NO_PROJECTS);

  const applyBulkUpdate = useCallback(
    async (request: ContextConnectionsBulkUpdateRequest, action: string) => {
      setPendingAction(action);
      try {
        const result = await mutateAsync(request);
        if (
          request.project &&
          currentProjectIdRef.current !== request.project
        ) {
          return null;
        }
        setLastResult(result);
        if (result.summary.failed > 0) {
          toast.warning(
            `${result.summary.updated} updated; ${result.summary.failed} failed.`,
          );
        } else if (result.summary.updated > 0) {
          toast.success(`${action} applied.`);
        } else {
          toast.info("No changes were needed.");
        }
        return result;
      } catch (error) {
        if (error instanceof ContextConnectionsRequestError) {
          const confirmationIssues = error.issues.filter(
            (issue) =>
              issue.code === "public_write_confirmation_required" ||
              issue.code === "sandbox_target_confirmation_required",
          );
          if (confirmationIssues.length > 0) {
            const confirmedRequest = { ...request };
            if (
              confirmationIssues.some(
                (issue) => issue.code === "public_write_confirmation_required",
              )
            ) {
              confirmedRequest.confirmPublicWrite = true;
            }
            if (
              confirmationIssues.some(
                (issue) => issue.code === "sandbox_target_confirmation_required",
              )
            ) {
              confirmedRequest.confirmSandboxTargets = true;
            }
            setServerConfirmation({
              request: confirmedRequest,
              issues: confirmationIssues,
            });
            return null;
          }
        }
        toast.error(
          error instanceof Error ? error.message : "The connection update failed.",
        );
        return null;
      } finally {
        if (!request.project || currentProjectIdRef.current === request.project) {
          setPendingAction(null);
        }
      }
    },
    [mutateAsync],
  );

  return (
    <div className="space-y-4" data-testid="project-knowledge-panel">
      {section === "agents" ? (
        <ProjectConnectionPanel
          key={`agents:${project.id}`}
          projectId={project.id}
          projectName={project.name}
          kind="agents"
          label="Agents"
          applyBulkUpdate={applyBulkUpdate}
          onRemove={setMembershipRemoval}
          disabled={mutationPending}
          pendingAction={pendingAction}
        />
      ) : (
        <Tabs
          value={section}
          onValueChange={(value) =>
            onSectionChange(value as ProjectKnowledgeSection)
          }
        >
        <TabsList
          variant="underline"
          aria-label="Project knowledge sections"
        >
          {KNOWLEDGE_SECTIONS.map((item) => (
            <TabsTrigger
              key={item.id}
              value={item.id}
              variant="underline"
              className="min-h-11"
            >
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="memory-spaces" className="mt-5">
          <ProjectConnectionPanel
            key={`memory-spaces:${project.id}`}
            projectId={project.id}
            projectName={project.name}
            kind="memory_spaces"
            label="Memory Spaces"
            applyBulkUpdate={applyBulkUpdate}
            onRemove={setMembershipRemoval}
            disabled={mutationPending}
            pendingAction={pendingAction}
          />
        </TabsContent>

        <TabsContent value="workspaces" className="mt-5">
          <ProjectConnectionPanel
            key={`workspaces:${project.id}`}
            projectId={project.id}
            projectName={project.name}
            kind="workspaces"
            label="Workspaces"
            applyBulkUpdate={applyBulkUpdate}
            onRemove={setMembershipRemoval}
            disabled={mutationPending}
            pendingAction={pendingAction}
          />
        </TabsContent>

        <TabsContent value="fold-sources" className="mt-5 space-y-10">
          <ProjectConnectionPanel
            key={`fold-source-connections:${project.id}`}
            projectId={project.id}
            projectName={project.name}
            kind="sources"
            label="Fold Sources"
            applyBulkUpdate={applyBulkUpdate}
            onRemove={setMembershipRemoval}
            disabled={mutationPending}
            pendingAction={pendingAction}
          />
          <FoldSourcesPanel key={`fold-sources:${project.id}`} project={project} />
        </TabsContent>

        </Tabs>
      )}

      {lastResult ? <BulkResultSummary result={lastResult} /> : null}

      <AlertDialog
        open={membershipRemoval !== null}
        onOpenChange={(open) => {
          if (!open) setMembershipRemoval(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{membershipRemoval?.title}</AlertDialogTitle>
            <AlertDialogDescription>
              {membershipRemoval?.description}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="min-h-11">Keep in project</AlertDialogCancel>
            <AlertDialogAction
              className="min-h-11 bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                const request = membershipRemoval?.request;
                const onApplied = membershipRemoval?.onApplied;
                setMembershipRemoval(null);
                if (request) {
                  void applyBulkUpdate(request, "Project removal").then(
                    (result) => {
                      if (result) onApplied?.();
                    },
                  );
                }
              }}
            >
              Remove from project
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={serverConfirmation !== null}
        onOpenChange={(open) => {
          if (!open) setServerConfirmation(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm this project change</AlertDialogTitle>
            <AlertDialogDescription>
              Review these warnings before updating the project.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul className="space-y-2 text-sm text-muted-foreground">
            {serverConfirmation?.issues.map((issue, index) => (
              <li key={`${issue.code}:${issue.entityId ?? index}`}>
                {issue.message}
              </li>
            ))}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel className="min-h-11">Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="min-h-11"
              onClick={() => {
                const request = serverConfirmation?.request;
                setServerConfirmation(null);
                if (request) void applyBulkUpdate(request, "Confirmed project update");
              }}
            >
              Confirm project change
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function ConnectionPicker({
  projectId,
  projectName,
  kind,
  selected,
  setSelected,
  policyUpdatingId,
  onLinkPolicyChange,
  inheritance,
  onRemoveItem,
  selectionActions,
}: {
  projectId: string;
  projectName: string;
  kind: ContextConnectionKind;
  selected: Set<string>;
  setSelected: Dispatch<SetStateAction<Set<string>>>;
  policyUpdatingId?: string | null;
  onLinkPolicyChange?: (
    entityId: string,
    policy: ContextConnectionLinkPolicy,
  ) => void;
  inheritance: InheritanceActions;
  /** Remove one of the project's own rows, from its ⋮ menu. */
  onRemoveItem: (item: KnowledgeInspectItem) => void;
  selectionActions: ReactNode;
}) {
  const headingId = useId();
  const copy = PROJECT_CONNECTION_COPY[kind];
  const [query, setQuery] = useState("");
  const [membership, setMembership] =
    useState<ContextConnectionMembershipFilter>("all");
  const debouncedQuery = useDebouncedValue(query);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const result = useContextConnectionsInspect({
    project: projectId,
    kind,
    membership,
    query: debouncedQuery || undefined,
    limit: PAGE_SIZE,
  });
  const items = useMemo(
    () => flattenPages(result.data?.pages),
    [result.data?.pages],
  );
  // Rows this project stopped getting from above fold into one line per
  // project they come from (private-repo/1p/plans/projects/sections/07-project-parents.md, U2).
  const visibleItems = useMemo(
    () => items.filter((item) => !isRemovedInherited(item)),
    [items],
  );
  const removedGroups = useMemo(() => removedInheritedGroups(items), [items]);
  // Straight after the rows from above, ahead of the Available rows.
  const removedAt = removedLinePosition(visibleItems);
  const passOnReceivers = usePassOnReceivers(projectId);
  const selectableItems = useMemo(
    () => items.filter((item) => item.membershipMutable),
    [items],
  );
  const allLoadedSelected =
    selectableItems.length > 0 &&
    selectableItems.every((item) => selected.has(item.id));
  // The count is the project's, not the view's: "3 of 7 in project" under every
  // filter and search, so the newest one read is held while the list for the
  // next view loads, and a view shown again from the cache does not take the
  // number back to what it was before the last change. A failed read has no
  // count to give, and the first read none yet.
  const latestTotals = result.data?.pages[0]?.totals;
  const [held, setHeld] = useState<{ totals: ContextConnectionInspectTotals; readAt: number }>();
  if (latestTotals && (!held || result.dataUpdatedAt > held.readAt)) {
    setHeld({ totals: latestTotals, readAt: result.dataUpdatedAt });
  }
  const totals = result.isError ? undefined : held?.totals;
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = result;

  const loadMore = useCallback(() => {
    if (!hasNextPage || isFetchingNextPage) return;
    void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  useInfiniteSentinel(
    sentinelRef,
    null,
    loadMore,
    Boolean(hasNextPage) && !isFetchingNextPage,
  );

  const removedLines = removedGroups.map((group) => (
    <RemovedInheritedLine
      key={group.originId}
      group={group}
      updating={group.items.some((item) => inheritance.updatingIds.has(item.id))}
      onShow={() => inheritance.restore(group)}
    />
  ));

  return (
    <section aria-labelledby={headingId} className="min-w-0 space-y-5" data-testid={`${kind}-connections`}>
      <SectionHeader
        headingId={headingId}
        testId="project-section-header"
        title={copy.title}
        description={copy.description}
        count={
          totals ? <SectionCount value={totals.linked} total={totals.all} label="in project" /> : undefined
        }
      />

      <div className="space-y-4">
        <ProjectListToolbar
          search={{ value: query, onChange: setQuery, label: `Search ${copy.plural}` }}
          filter={
            <SegmentedFilter
              value={membership}
              onChange={(next) => setMembership(next)}
              options={PROJECT_CONNECTION_FILTERS}
              label={`Show ${copy.plural}`}
            />
          }
        />

        <div className={SECTION_LIST_CLASS}>
          <ProjectSelectionControls
            selectedCount={selected.size}
            canSelectLoaded={selectableItems.length > 0 && !allLoadedSelected}
            onSelectLoaded={() => {
              setSelected((current) => {
                const next = new Set(current);
                for (const item of selectableItems) next.add(item.id);
                return next;
              });
            }}
            onClear={() => setSelected(new Set())}
          >
            {selectionActions}
          </ProjectSelectionControls>

          <div
            className="divide-y divide-border"
            data-testid={`${kind}-connection-list`}
          >
            {result.isPending ? (
              <div className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading connections…
              </div>
            ) : result.isError ? (
              <div className="flex min-h-48 flex-col items-center justify-center gap-3 p-4 text-center">
                <p className="text-sm text-destructive">
                  {result.error instanceof Error
                    ? result.error.message
                    : "Could not load connections."}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => void result.refetch()}
                >
                  Try again
                </Button>
              </div>
            ) : visibleItems.length === 0 && removedGroups.length === 0 ? (
              <div className="flex min-h-48 flex-col items-center justify-center gap-2 p-4 text-center">
                <Search className="h-6 w-6 text-muted-foreground/60" />
                <p className="text-sm font-medium">No matching items</p>
                <p className="text-xs text-muted-foreground">
                  Change the search or membership filter.
                </p>
              </div>
            ) : (
              visibleItems.map((item, index) => {
                const mutable = item.membershipMutable;
                const fromAbove = inheritedOnlyFrom(item);
                const knowledgeItem = isKnowledgeItem(item) ? item : null;
                const directPolicy =
                  (item.entityType === "memory" || item.entityType === "workspace") &&
                  item.linked &&
                  item.membershipMutable;
                const checkboxId = `context-${kind}-${item.id}`;
                const itemDescription = describeItem(item);
                return (
                  <Fragment key={item.id}>
                    {index === removedAt ? removedLines : null}
                    <div
                      className="flex min-h-16 flex-col items-stretch gap-2 py-1 pr-2 [content-visibility:auto] [contain-intrinsic-size:0_64px] sm:flex-row sm:items-center sm:py-0"
                    >
                      <label
                        htmlFor={fromAbove ? undefined : checkboxId}
                        className={cn(
                          "flex min-h-16 min-w-0 flex-1 items-center gap-3 px-3 py-2 sm:px-4",
                          mutable
                            ? "cursor-pointer"
                            : fromAbove
                              ? null
                              : "cursor-not-allowed opacity-75",
                        )}
                      >
                        {fromAbove ? (
                          // A row from a project above is changed with its own
                          // control, never in a bulk selection; the gap keeps it
                          // in line with the rows that have a checkbox.
                          <span className="h-4 w-4 shrink-0" aria-hidden="true" />
                        ) : (
                          <Checkbox
                            id={checkboxId}
                            checked={selected.has(item.id)}
                            disabled={!mutable}
                            onCheckedChange={(checked) =>
                              updateSelection(setSelected, item.id, checked === true)
                            }
                          />
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-medium">{item.name}</span>
                            {fromAbove ? null : (
                              <Badge
                                variant={item.membership === "available" ? "outline" : "secondary"}
                                className="text-[10px]"
                              >
                                {describeMembership(item)}
                              </Badge>
                            )}
                            {knowledgeItem?.fromProject && knowledgeItem.membership !== "inherited" ? (
                              <FromProjectChip fromProject={knowledgeItem.fromProject} />
                            ) : null}
                            {knowledgeItem?.passOn === false ? <NotPassedOnChip /> : null}
                            {!mutable && !fromAbove ? (
                              <Badge variant="outline" className="text-[10px]">
                                <Lock className="mr-1 h-3 w-3" /> Locked
                              </Badge>
                            ) : null}
                            {(item.entityType === "memory" || item.entityType === "workspace") &&
                            item.global ? (
                              <Badge variant="secondary" className="text-[10px]">
                                Global
                              </Badge>
                            ) : null}
                            {item.entityType === "workspace" && item.binding === "bound" ? (
                              <Badge variant="done" className="text-[10px]">
                                <Check aria-hidden="true" /> Fold connected
                              </Badge>
                            ) : item.entityType === "workspace" && item.binding === "source_unavailable" ? (
                              <Badge variant="destructive" className="text-[10px]">
                                Fold unavailable
                              </Badge>
                            ) : item.entityType === "memory" ? (
                              <Badge
                                variant={item.binding === "bound" ? "outline" : "destructive"}
                                className="text-[10px]"
                              >
                                {item.binding === "bound" ? "Fold connected" : "Missing Fold binding"}
                              </Badge>
                            ) : null}
                            {item.entityType === "agent" && item.sandboxed ? (
                              <Badge variant="outline" className="text-[10px]">
                                Sandboxed
                              </Badge>
                            ) : null}
                            {/* Membership is the ONE thing a person may change about
                                an agent another installation shares (operator ruling,
                                2026-09-20: the local receiver puts it wherever it
                                likes), so this picker is exactly where they need to
                                be able to tell one apart from an agent of ours. */}
                            {item.entityType === "agent" && isRemoteAgent(item) ? <RemoteAgentBadge /> : null}
                          </span>
                          {itemDescription ? (
                            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                              {itemDescription}
                            </span>
                          ) : null}
                        </span>
                      </label>
                      {directPolicy ||
                      fromAbove ||
                      knowledgeItem?.passOn !== undefined ||
                      knowledgeItem?.searchMode !== undefined ? (
                        // On a phone the two selects take a line each when they
                        // do not fit side by side; from sm up they sit in a row.
                        <div className="flex flex-wrap items-center gap-1 px-3 pb-2 sm:flex-nowrap sm:px-4 sm:pb-0 sm:pl-0">
                          {(item.entityType === "memory" || item.entityType === "workspace") &&
                          directPolicy ? (
                            <>
                              <Select
                                value={item.linkPolicy ?? "use"}
                                disabled={policyUpdatingId === item.id}
                                onValueChange={(value) =>
                                  onLinkPolicyChange?.(
                                    item.id,
                                    value as ContextConnectionLinkPolicy,
                                  )
                                }
                              >
                                <SelectTrigger
                                  className="h-11 min-w-0 flex-1 basis-36 text-xs sm:h-8 sm:w-40 sm:flex-none sm:basis-auto"
                                  aria-label={`How agents use ${item.name}`}
                                >
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="use">
                                    {knowledgeAccessLabel("use", item.entityType)}
                                  </SelectItem>
                                  <SelectItem value="manage">
                                    {knowledgeAccessLabel("manage", item.entityType)}
                                  </SelectItem>
                                </SelectContent>
                              </Select>
                              <span className="sr-only" aria-live="polite">
                                {policyUpdatingId === item.id
                                  ? `Updating ${item.name}`
                                  : knowledgeAccessLabel(
                                      item.linkPolicy ?? "use",
                                      item.entityType,
                                    )}
                              </span>
                            </>
                          ) : null}
                          {fromAbove && knowledgeItem ? (
                            <InheritedAccessSelect
                              itemName={item.name}
                              entityType={knowledgeItem.entityType}
                              fromProject={fromAbove}
                              projectName={projectName}
                              updating={inheritance.updatingIds.has(item.id)}
                              onChange={(access) => inheritance.setAccess(knowledgeItem, access)}
                            />
                          ) : null}
                          {knowledgeItem?.searchMode !== undefined ? (
                            // Shown exactly where the runtime reports a search
                            // setting: every row the project reaches.
                            <SearchModeSelect
                              itemName={item.name}
                              searchMode={knowledgeItem.searchMode}
                              searchModeFrom={knowledgeItem.searchModeFrom}
                              projectName={projectName}
                              hasSubProjects={passOnReceivers.length > 0}
                              updating={inheritance.updatingIds.has(item.id)}
                              onChange={(mode) => inheritance.setSearchMode(knowledgeItem, mode)}
                            />
                          ) : null}
                          {knowledgeItem?.passOn !== undefined ? (
                            <PassOnMenu
                              itemName={item.name}
                              passOn={knowledgeItem.passOn}
                              receivers={passOnReceivers}
                              updating={inheritance.updatingIds.has(item.id)}
                              onPassOnChange={(passOn) => inheritance.setPassOn(knowledgeItem, passOn)}
                              onRemove={
                                knowledgeItem.membership === "direct" && knowledgeItem.membershipMutable
                                  ? () => onRemoveItem(knowledgeItem)
                                  : undefined
                              }
                            />
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </Fragment>
                );
              })
            )}
            {result.isPending || result.isError || removedAt < visibleItems.length ? null : removedLines}
            <div ref={sentinelRef} className="h-px" aria-hidden="true" />
            {isFetchingNextPage ? (
              <div className="flex min-h-11 items-center justify-center gap-2 text-xs text-muted-foreground" role="status">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Loading more…
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

function BulkResultSummary({
  result,
}: {
  result: ContextConnectionsBulkUpdateResponse;
}) {
  const failures = result.results.filter((entry) => entry.status === "failed");
  return (
    <Alert variant={failures.length > 0 ? "destructive" : "default"} tone={failures.length > 0 ? "danger" : "success"} accent>
      {failures.length > 0 ? <AlertCircle aria-hidden="true" /> : <Check aria-hidden="true" />}
      <AlertTitle>
        {result.summary.updated} updated, {result.summary.unchanged} unchanged
        {result.summary.failed > 0 ? `, ${result.summary.failed} failed` : ""}
      </AlertTitle>
      <AlertDescription>
        {failures.length === 0 ? (
          <p>Project knowledge is up to date.</p>
        ) : (
          <ul className="mt-2 space-y-1">
            {failures.map((failure) => (
              <li key={`${failure.type}:${failure.entityType}:${failure.entityId}`}>
                {failure.message ?? `${failure.entityId}: ${failure.code ?? "update failed"}`}
              </li>
            ))}
          </ul>
        )}
      </AlertDescription>
    </Alert>
  );
}

function ProjectConnectionPanel({
  projectId,
  projectName,
  kind,
  label,
  applyBulkUpdate,
  onRemove,
  disabled,
  pendingAction,
}: {
  projectId: string;
  projectName: string;
  kind: ContextConnectionKind;
  /** The tab's name, which the confirmations and the "applied" notice use. */
  label: string;
  applyBulkUpdate: (
    request: ContextConnectionsBulkUpdateRequest,
    action: string,
  ) => Promise<ContextConnectionsBulkUpdateResponse | null>;
  onRemove: (value: MembershipRemoval) => void;
  disabled: boolean;
  pendingAction: string | null;
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [linkPolicyOpen, setLinkPolicyOpen] = useState(false);
  const [linkPolicy, setLinkPolicy] =
    useState<ContextConnectionLinkPolicy>("use");
  const [policyUpdatingId, setPolicyUpdatingId] = useState<string | null>(null);
  const inheritance = useInheritanceActions(projectId);
  const idsKey =
    kind === "agents"
      ? "agentIds"
      : kind === "memory_spaces"
        ? "memoryIds"
        : kind === "workspaces"
          ? "workspaceIds"
          : "sourceIds";
  const itemLabel =
    kind === "agents"
      ? "agent"
      : kind === "memory_spaces"
        ? "Memory Space"
        : kind === "workspaces"
          ? "Workspace"
          : "Fold Source";
  const policyItemLabel =
    kind === "memory_spaces" ? "shared Memory Space" : "Workspace";
  const workspacePolicy = kind === "workspaces";

  const membershipRequest = useCallback(
    (action: "ensure" | "remove"): ContextConnectionsBulkUpdateRequest => ({
      project: projectId,
      [idsKey]: [...selected],
      membershipAction: action,
    }),
    [idsKey, projectId, selected],
  );

  const addSelected = useCallback(async () => {
    if (kind === "memory_spaces" || kind === "workspaces") {
      setLinkPolicy("use");
      setLinkPolicyOpen(true);
      return;
    }
    const result = await applyBulkUpdate(
      membershipRequest("ensure"),
      `${label} membership`,
    );
    if (result) setSelected(new Set());
  }, [applyBulkUpdate, kind, label, membershipRequest]);

  const applyLinkPolicy = useCallback(async () => {
    const result = await applyBulkUpdate(
      {
        ...membershipRequest("ensure"),
        linkPolicy,
      },
      `${policyItemLabel} use`,
    );
    if (!result) return;
    setLinkPolicyOpen(false);
    setSelected(new Set());
  }, [applyBulkUpdate, linkPolicy, membershipRequest, policyItemLabel]);

  const changeLinkPolicy = useCallback(
    async (entityId: string, policy: ContextConnectionLinkPolicy) => {
      setPolicyUpdatingId(entityId);
      try {
        await applyBulkUpdate(
          {
            project: projectId,
            ...(kind === "memory_spaces"
              ? { memoryIds: [entityId] }
              : { workspaceIds: [entityId] }),
            membershipAction: "ensure",
            linkPolicy: policy,
          },
          `${policyItemLabel} use`,
        );
      } finally {
        setPolicyUpdatingId(null);
      }
    },
    [applyBulkUpdate, kind, policyItemLabel, projectId],
  );

  const removeItem = useCallback(
    (item: KnowledgeInspectItem) =>
      onRemove({
        request: {
          project: projectId,
          [idsKey]: [item.id],
          membershipAction: "remove",
        },
        title: `Remove ${item.name} from this project?`,
        description: `${
          item.entityType === "source"
            ? "This disconnects the Fold Source from this project."
            : `This removes the ${itemLabel} from this project.`
        } Sub-projects that get it from here stop getting it too.`,
        onApplied: () =>
          setSelected((current) => {
            const next = new Set(current);
            next.delete(item.id);
            return next;
          }),
      }),
    [idsKey, itemLabel, onRemove, projectId],
  );

  return (
    <div>
      <ConnectionPicker
        projectId={projectId}
        projectName={projectName}
        kind={kind}
        selected={selected}
        setSelected={setSelected}
        policyUpdatingId={policyUpdatingId}
        onLinkPolicyChange={changeLinkPolicy}
        inheritance={inheritance}
        onRemoveItem={removeItem}
        selectionActions={selected.size > 0 ? (
          <ProjectSelectionActions
            pendingAction={pendingAction}
            addDisabled={disabled}
            removeDisabled={disabled}
            onAdd={() => void addSelected()}
            onRemove={() =>
              onRemove({
                request: membershipRequest("remove"),
                title: `Remove selected ${label.toLowerCase()} from this project?`,
                description:
                  kind === "agents"
                    ? "This removes the selected agents, their primary Memory Spaces and their own Workspaces from this project. Shared resources stay if they are connected separately."
                    : kind === "memory_spaces"
                      ? "This removes the selected shared Memory Spaces from this project."
                      : kind === "workspaces"
                        ? "This removes the selected Workspaces from this project."
                        : "This disconnects the selected Fold Sources from this project.",
                onApplied: () => setSelected(new Set()),
              })
            }
          />
        ) : null}
      />

      <Dialog
        open={linkPolicyOpen}
        onOpenChange={(open) => {
          if (!disabled) setLinkPolicyOpen(open);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              How should agents in this project use it?
            </DialogTitle>
            <DialogDescription>
              This policy applies to the selected {policyItemLabel}
              {selected.size === 1 ? "" : "s"} in {projectName}.
            </DialogDescription>
          </DialogHeader>
          <RadioGroup
            value={linkPolicy}
            onValueChange={(value) =>
              setLinkPolicy(value as ContextConnectionLinkPolicy)
            }
            className="gap-1"
          >
            {/* Only the chosen row has an edge; the other keeps a clear one, so nothing moves when the choice does. */}
            <Label
              htmlFor="project-memory-policy-knowledge"
              className={cn(
                "flex min-h-20 cursor-pointer items-start gap-3 rounded-lg border border-transparent p-4",
                linkPolicy === "use" && "border-primary bg-primary/5",
              )}
            >
              <RadioGroupItem
                id="project-memory-policy-knowledge"
                value="use"
                className="mt-0.5"
              />
              <span>
                <span className="block text-sm font-semibold">
                  {workspacePolicy ? "Use files" : "Use as knowledge"}
                </span>
                <span className="mt-1 block text-xs font-normal text-muted-foreground">
                  {workspacePolicy
                    ? "Agents in this project can read, search and preview its files. This does not attach Fold."
                    : "Agents in this project can read and search it. This is the recommended default."}
                </span>
              </span>
            </Label>
            <Label
              htmlFor="project-memory-policy-knowledge-write"
              className={cn(
                "flex min-h-20 cursor-pointer items-start gap-3 rounded-lg border border-transparent p-4",
                linkPolicy === "manage" &&
                  "border-primary bg-primary/5",
              )}
            >
              <RadioGroupItem
                id="project-memory-policy-knowledge-write"
                value="manage"
                className="mt-0.5"
              />
              <span>
                <span className="block text-sm font-semibold">
                  {workspacePolicy ? "Use and update files" : "Use and update"}
                </span>
                <span className="mt-1 block text-xs font-normal text-muted-foreground">
                  {workspacePolicy
                    ? "Agents can also create and update its files. This does not attach Fold."
                    : "Agents can read, search and update it. Use this only when every project agent may make changes."}
                </span>
              </span>
            </Label>
          </RadioGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={disabled}
              onClick={() => setLinkPolicyOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              className="min-h-11"
              disabled={disabled}
              onClick={() => void applyLinkPolicy()}
            >
              {disabled ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Add to project
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
