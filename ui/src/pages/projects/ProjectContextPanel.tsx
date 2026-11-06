import {
  Fragment,
  useCallback,
  useEffect,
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
  Unplug,
  X,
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
import { Input } from "@/components/ui/input";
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
  removedRowCount,
  type KnowledgeInspectItem,
} from "./knowledge/inherited-row-options";
import { NotPassedOnChip, PassOnMenu } from "./knowledge/PassOnMenu";
import { usePassOnReceivers } from "./knowledge/pass-on";
import { RemovedInheritedLine } from "./knowledge/RemovedInheritedLine";
import {
  type InheritanceActions,
  useInheritanceActions,
} from "./knowledge/useInheritanceActions";
import ProjectKnowledgeStickyHeader, {
  PROJECT_KNOWLEDGE_SCOPE_NOTE_CLASS,
} from "./ProjectKnowledgeStickyHeader";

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
    <div className="-mr-6 space-y-4" data-testid="project-knowledge-panel">
      {section === "agents" ? (
        <ProjectConnectionPanel
          key={`agents:${project.id}`}
          projectId={project.id}
          projectName={project.name}
          kind="agents"
          title="Agents"
          description="Agents in this project. Adding one also brings its primary Memory Space and own Workspace."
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
          className="pr-6"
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
            title="Memory Spaces"
            description="Shared Memory Spaces only. Agent-owned Memory Spaces follow their agents."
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
            title="Workspaces"
            description="Standalone working file areas. Project access does not attach Fold; enable it from a Workspace's Knowledge tab only when its files need semantic search. Agent-owned and Memory Space Workspaces follow their owners."
            applyBulkUpdate={applyBulkUpdate}
            onRemove={setMembershipRemoval}
            disabled={mutationPending}
            pendingAction={pendingAction}
          />
        </TabsContent>

        <TabsContent value="fold-sources" className="mt-5">
          <ProjectConnectionPanel
            key={`fold-source-connections:${project.id}`}
            projectId={project.id}
            projectName={project.name}
            kind="sources"
            title="Fold Sources"
            description="Fold projects this project can search. Projects indexed on this instance's own Fold appear here ready to connect; another server's Fold is added below and needs its own key."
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

function ProjectSelectionActions({
  pendingAction,
  disabled,
  onAdd,
  onRemove,
}: {
  pendingAction: string | null;
  disabled: boolean;
  onAdd: () => void;
  onRemove: () => void;
}) {
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-1.5"
      data-testid="project-selection-actions"
    >
      {pendingAction ? (
        <span
          className="flex min-h-11 items-center gap-1.5 text-xs text-muted-foreground sm:min-h-8"
          role="status"
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Applying {pendingAction}…
        </span>
      ) : null}
      <div className="flex min-w-0 flex-1 gap-1.5 sm:flex-none">
          <Button
            type="button"
            size="sm"
            className="min-h-11 flex-1 px-3 text-xs sm:h-8 sm:min-h-8 sm:flex-none"
            disabled={disabled}
            onClick={onAdd}
          >
            <Check className="h-3.5 w-3.5" />
            Add selected
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 flex-1 px-3 text-xs text-destructive hover:text-destructive sm:h-8 sm:min-h-8 sm:flex-none"
            disabled={disabled}
            onClick={onRemove}
          >
            <Unplug className="h-3.5 w-3.5" />
            Remove selected
          </Button>
      </div>
    </div>
  );
}

function ConnectionPicker({
  projectId,
  projectName,
  kind,
  description,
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
  description: string;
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
  // The rows the list shows: the removed rows are counted by their line.
  const total = Math.max(0, (result.data?.pages[0]?.total ?? 0) - removedRowCount(removedGroups));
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
    <div className="min-w-0">
      <ProjectKnowledgeStickyHeader className="pr-6">
        <div className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
          <p className={cn(PROJECT_KNOWLEDGE_SCOPE_NOTE_CLASS, "min-w-0")}>
            {description}
          </p>
          <div
            className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground sm:min-h-8 sm:justify-end"
            data-testid="project-connection-metadata"
          >
            {selected.size > 0 ? (
              <span className="whitespace-nowrap" aria-live="polite">
                {selected.size} {kind === "memory_spaces" ? "Memory Space" : kind.slice(0, -1)}
                {selected.size === 1 ? "" : "s"} selected
              </span>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 px-2 text-xs sm:h-8 sm:min-h-8"
              disabled={selectableItems.length === 0 || allLoadedSelected}
              onClick={() => {
                setSelected((current) => {
                  const next = new Set(current);
                  for (const item of selectableItems) next.add(item.id);
                  return next;
                });
              }}
            >
              Select loaded
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 px-2 text-xs sm:h-8 sm:min-h-8"
              disabled={selected.size === 0}
              onClick={() => setSelected(new Set())}
            >
              Clear selected
            </Button>
            <span
              className="ml-1 shrink-0 whitespace-nowrap"
              aria-live="polite"
            >
              {total} result{total === 1 ? "" : "s"}
            </span>
          </div>
        </div>
        <div className="mt-2 flex min-w-0 flex-col gap-2 lg:flex-row lg:items-center">
          <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row">
            <div className="relative min-w-0 flex-1">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={`Search ${kind === "memory_spaces" ? "Memory Spaces" : kind}…`}
                aria-label={`Search ${kind === "memory_spaces" ? "Memory Spaces" : kind}`}
                className={cn("h-11 pl-9 sm:h-8", query && "pr-11")}
              />
              {query ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute right-0 top-0 h-11 w-11 cursor-pointer text-muted-foreground hover:text-foreground sm:h-8 sm:w-8"
                  aria-label={`Clear ${kind === "memory_spaces" ? "Memory Spaces" : kind} search`}
                  onClick={() => setQuery("")}
                >
                  <X className="h-4 w-4" />
                </Button>
              ) : null}
            </div>
            <Select
              value={membership}
              onValueChange={(value) =>
                setMembership(value as ContextConnectionMembershipFilter)
              }
            >
              <SelectTrigger
                className="h-11 w-full text-xs sm:h-8 sm:w-36"
                aria-label={`Filter ${kind} by project membership`}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All</SelectItem>
                <SelectItem value="linked">In project</SelectItem>
                <SelectItem value="available">Available</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {selectionActions ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1 lg:shrink-0">
              {selectionActions}
            </div>
          ) : null}
        </div>
      </ProjectKnowledgeStickyHeader>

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
                  {directPolicy || fromAbove || knowledgeItem?.passOn !== undefined ? (
                    <div className="flex items-center gap-1 px-3 pb-2 sm:px-4 sm:pb-0 sm:pl-0">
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
                              className="h-11 min-w-0 flex-1 text-xs sm:h-8 sm:w-40 sm:flex-none"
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
  title,
  description,
  applyBulkUpdate,
  onRemove,
  disabled,
  pendingAction,
}: {
  projectId: string;
  projectName: string;
  kind: ContextConnectionKind;
  title: string;
  description: string;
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
      `${title} membership`,
    );
    if (result) setSelected(new Set());
  }, [applyBulkUpdate, kind, membershipRequest, title]);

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
        description={description}
        selected={selected}
        setSelected={setSelected}
        policyUpdatingId={policyUpdatingId}
        onLinkPolicyChange={changeLinkPolicy}
        inheritance={inheritance}
        onRemoveItem={removeItem}
        selectionActions={selected.size > 0 ? (
          <ProjectSelectionActions
            pendingAction={pendingAction}
            disabled={disabled}
            onAdd={() => void addSelected()}
            onRemove={() =>
              onRemove({
                request: membershipRequest("remove"),
                title: `Remove selected ${title.toLowerCase()} from this project?`,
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
            className="gap-3"
          >
            <Label
              htmlFor="project-memory-policy-knowledge"
              className={cn(
                "flex min-h-20 cursor-pointer items-start gap-3 rounded-lg border p-4",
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
                "flex min-h-20 cursor-pointer items-start gap-3 rounded-lg border p-4",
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
