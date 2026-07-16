import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  AlertCircle,
  Bot,
  Brain,
  BriefcaseBusiness,
  Check,
  ChevronDown,
  Eye,
  HardDrive,
  Loader2,
  Lock,
  Search,
  ShieldMinus,
  Sparkles,
  Unplug,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";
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
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ContextConnectionsRequestError,
  type ContextConnectionAccessPreset,
  type ContextConnectionInspectItem,
  type ContextConnectionKind,
  type ContextConnectionMembershipFilter,
  type ContextConnectionPreviewSource,
  type ContextConnectionPreviewUnavailable,
  type ContextConnectionsBulkUpdateRequest,
  type ContextConnectionsBulkUpdateResponse,
  type ContextConnectionsIssue,
  useContextConnectionsBulkMutation,
  useContextConnectionsEventRefresh,
  useContextConnectionsInspect,
  useContextConnectionsPreview,
} from "@/gateway/contextConnectionsApi";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { PROJECT_MANAGE_SKILLS_ROUTE } from "@/lib/project-routes";
import { cn } from "@/lib/utils";
import type { Project } from "@/monitors/projects";

const PAGE_SIZE = 40;

const ACCESS_PRESETS: Array<{
  id: ContextConnectionAccessPreset;
  label: string;
  description: string;
  icon: typeof Brain;
}> = [
  {
    id: "use_for_context",
    label: "Use for context",
    description: "Allow reading and automatic search without changing write access.",
    icon: Brain,
  },
  {
    id: "use_for_work",
    label: "Use for work",
    description: "Allow reading, automatic search and saving.",
    icon: BriefcaseBusiness,
  },
  {
    id: "read_only",
    label: "Read only",
    description: "Allow reading, but not saving or automatic search.",
    icon: Eye,
  },
  {
    id: "remove_access",
    label: "Remove access",
    description: "Remove access from every project. Project membership is unchanged.",
    icon: ShieldMinus,
  },
];

type PreviewAgent = { id: string; name: string };

type MembershipRemoval = {
  request: ContextConnectionsBulkUpdateRequest;
  title: string;
  description: string;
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

function formatCode(value: string): string {
  const words = value.replaceAll("_", " ");
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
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

function selectionLabel(agents: number, memories: number): string {
  return `${agents} agent${agents === 1 ? "" : "s"} and ${memories} Memory Space${memories === 1 ? "" : "s"}`;
}

export default function ProjectContextPanel({ project }: { project: Project }) {
  const [selectedAgents, setSelectedAgents] = useState<Set<string>>(
    () => new Set(),
  );
  const [selectedMemories, setSelectedMemories] = useState<Set<string>>(
    () => new Set(),
  );
  const [previewAgent, setPreviewAgent] = useState<PreviewAgent | null>(null);
  const [lastResult, setLastResult] =
    useState<ContextConnectionsBulkUpdateResponse | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [membershipRemoval, setMembershipRemoval] =
    useState<MembershipRemoval | null>(null);
  const [serverConfirmation, setServerConfirmation] =
    useState<ServerConfirmation | null>(null);
  const [accessRemoval, setAccessRemoval] =
    useState<ContextConnectionsBulkUpdateRequest | null>(null);
  const [stateProjectId, setStateProjectId] = useState(project.id);
  const currentProjectIdRef = useRef(project.id);
  const { mutateAsync, isPending: mutationPending } =
    useContextConnectionsBulkMutation(project.id);

  if (stateProjectId !== project.id) {
    setStateProjectId(project.id);
    currentProjectIdRef.current = project.id;
    setSelectedAgents(new Set());
    setSelectedMemories(new Set());
    setPreviewAgent(null);
    setLastResult(null);
    setPendingAction(null);
    setMembershipRemoval(null);
    setServerConfirmation(null);
    setAccessRemoval(null);
  }

  useContextConnectionsEventRefresh(project.id);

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

  const applyPreset = useCallback(
    (preset: ContextConnectionAccessPreset, label: string) => {
      if (selectedAgents.size === 0 || selectedMemories.size === 0) return;
      const request: ContextConnectionsBulkUpdateRequest = {
        project: project.id,
        agentIds: [...selectedAgents],
        memoryIds: [...selectedMemories],
        accessPreset: preset,
      };
      if (preset === "remove_access") {
        setAccessRemoval(request);
        return;
      }
      request.membershipAction = "ensure";
      void applyBulkUpdate(request, label);
    },
    [applyBulkUpdate, project.id, selectedAgents, selectedMemories],
  );

  const changePrimaryMembership = useCallback(
    (action: "ensure" | "remove") => {
      if (selectedAgents.size === 0 && selectedMemories.size === 0) return;
      const request: ContextConnectionsBulkUpdateRequest = {
        project: project.id,
        agentIds: [...selectedAgents],
        memoryIds: [...selectedMemories],
        membershipAction: action,
      };
      if (action === "remove") {
        setMembershipRemoval({
          request,
          title: "Remove selected items from this project?",
          description:
            "This changes project membership only. Existing Memory Space access may still apply in other projects.",
        });
        return;
      }
      void applyBulkUpdate(request, "Project membership");
    },
    [applyBulkUpdate, project.id, selectedAgents, selectedMemories],
  );

  const selectedRelationshipCount =
    selectedAgents.size * selectedMemories.size;
  const canApplyPreset =
    selectedAgents.size > 0 &&
    selectedMemories.size > 0 &&
    !mutationPending;
  const hasPrimarySelection =
    selectedAgents.size > 0 || selectedMemories.size > 0;

  return (
    <div className="space-y-5">
      <div className="max-w-3xl">
        <h2 className="text-xl font-semibold">Project Knowledge</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Connect agents to Memory Spaces for {project.name}.
        </p>
      </div>

      <div
        className="grid grid-cols-1 gap-4 lg:grid-cols-2"
        data-testid="primary-connection-pickers"
      >
        <ConnectionPicker
          projectId={project.id}
          kind="agents"
          title="1. Select agents"
          description="Choose the agents that can use this project's knowledge."
          selected={selectedAgents}
          setSelected={setSelectedAgents}
          previewAgent={previewAgent}
          onPreviewAgent={setPreviewAgent}
        />
        <ConnectionPicker
          projectId={project.id}
          kind="memory_spaces"
          title="2. Select Memory Spaces"
          description="Choose the Memory Spaces those agents can use."
          selected={selectedMemories}
          setSelected={setSelectedMemories}
        />
      </div>

      <AccessPresetBar
        projectName={project.name}
        agentCount={selectedAgents.size}
        memoryCount={selectedMemories.size}
        relationshipCount={selectedRelationshipCount}
        pendingAction={pendingAction}
        canApply={canApplyPreset}
        onApply={applyPreset}
      />

      <Card className="p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-base font-semibold">Project membership</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              Project membership is separate from Memory Space access. Removing
              an item here does not revoke access in other projects.
            </p>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={!hasPrimarySelection || mutationPending}
              onClick={() => changePrimaryMembership("ensure")}
            >
              <Check />
              Add selected to project
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 text-destructive hover:text-destructive"
              disabled={!hasPrimarySelection || mutationPending}
              onClick={() => changePrimaryMembership("remove")}
            >
              <Unplug />
              Remove selected from project
            </Button>
          </div>
        </div>
      </Card>

      <EffectiveContextPreview
        projectId={project.id}
        agent={previewAgent}
      />

      {lastResult ? <BulkResultSummary result={lastResult} /> : null}

      <div className="space-y-3">
        <div>
          <h3 className="text-base font-semibold">Other knowledge sources</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Manage Workspaces and standalone Fold sources for this project.
          </p>
        </div>
        <SecondaryConnectionSection
          projectId={project.id}
          kind="workspaces"
          title="Workspaces"
          description="A Workspace can contribute its attached Fold source."
          applyBulkUpdate={applyBulkUpdate}
          onRemove={setMembershipRemoval}
          disabled={mutationPending}
        />
        <SecondaryConnectionSection
          projectId={project.id}
          kind="sources"
          title="Standalone Fold sources"
          description="Memory Space and Workspace sources are managed through their resources."
          applyBulkUpdate={applyBulkUpdate}
          onRemove={setMembershipRemoval}
          disabled={mutationPending}
        />
      </div>

      <AlertDialog
        open={accessRemoval !== null}
        onOpenChange={(open) => {
          if (!open) setAccessRemoval(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove access from every project?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the selected agents&apos; access to these Memory Spaces
              in every project. Project memberships are unchanged.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="min-h-11">Keep access</AlertDialogCancel>
            <AlertDialogAction
              className="min-h-11 bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                const request = accessRemoval;
                setAccessRemoval(null);
                if (request) void applyBulkUpdate(request, "Remove access");
              }}
            >
              Remove access from all projects
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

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
                setMembershipRemoval(null);
                if (request) void applyBulkUpdate(request, "Project removal");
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
            <AlertDialogTitle>Confirm this access change</AlertDialogTitle>
            <AlertDialogDescription>
              Review these warnings before changing access.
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
                if (request) void applyBulkUpdate(request, "Confirmed access preset");
              }}
            >
              Confirm access change
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function AccessPresetBar({
  projectName,
  agentCount,
  memoryCount,
  relationshipCount,
  pendingAction,
  canApply,
  onApply,
}: {
  projectName: string;
  agentCount: number;
  memoryCount: number;
  relationshipCount: number;
  pendingAction: string | null;
  canApply: boolean;
  onApply: (preset: ContextConnectionAccessPreset, label: string) => void;
}) {
  return (
    <Card className="sticky bottom-3 z-20 border-primary/25 bg-card/95 p-4 shadow-lg backdrop-blur">
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h3 className="text-base font-semibold">3. Apply access</h3>
            <p className="mt-1 text-xs text-muted-foreground" aria-live="polite">
              {selectionLabel(agentCount, memoryCount)} selected
              {relationshipCount > 0
                ? `, affecting ${relationshipCount} relationship${relationshipCount === 1 ? "" : "s"}`
                : ". Select at least one of each to continue."}
            </p>
          </div>
          {pendingAction ? (
            <span className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
              <Loader2 className="h-4 w-4 animate-spin" />
              Applying {pendingAction}…
            </span>
          ) : null}
        </div>
        <p className="rounded-lg border border-border bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
          Memory Space access applies across projects. Project membership here
          applies only to {projectName}.
        </p>
        <div className="grid grid-cols-2 gap-2 xl:grid-cols-4">
          {ACCESS_PRESETS.map((preset) => {
            const Icon = preset.icon;
            return (
              <Button
                key={preset.id}
                type="button"
                variant={preset.id === "use_for_context" ? "default" : "outline"}
                className={cn(
                  "h-auto min-h-14 justify-start whitespace-normal px-3 py-2 text-left sm:px-4",
                  preset.id === "remove_access" &&
                    "text-destructive hover:text-destructive",
                )}
                disabled={!canApply}
                onClick={() => onApply(preset.id, preset.label)}
              >
                <Icon className="h-4 w-4" />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{preset.label}</span>
                  <span className="mt-0.5 hidden text-xs font-normal opacity-75 sm:block">
                    {preset.description}
                  </span>
                </span>
              </Button>
            );
          })}
        </div>
      </div>
    </Card>
  );
}

function ConnectionPicker({
  projectId,
  kind,
  title,
  description,
  selected,
  setSelected,
  previewAgent,
  onPreviewAgent,
}: {
  projectId: string;
  kind: ContextConnectionKind;
  title: string;
  description: string;
  selected: Set<string>;
  setSelected: Dispatch<SetStateAction<Set<string>>>;
  previewAgent?: PreviewAgent | null;
  onPreviewAgent?: (agent: PreviewAgent) => void;
}) {
  const [query, setQuery] = useState("");
  const [membership, setMembership] =
    useState<ContextConnectionMembershipFilter>("all");
  const debouncedQuery = useDebouncedValue(query);
  const listRef = useRef<HTMLDivElement>(null);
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
  const selectableItems = useMemo(
    () => items.filter((item) => item.membershipMutable),
    [items],
  );
  const allLoadedSelected =
    selectableItems.length > 0 &&
    selectableItems.every((item) => selected.has(item.id));
  const total = result.data?.pages[0]?.total ?? 0;
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = result;

  const loadMore = useCallback(() => {
    if (!hasNextPage || isFetchingNextPage) return;
    void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  useInfiniteSentinel(
    sentinelRef,
    listRef,
    loadMore,
    Boolean(hasNextPage) && !isFetchingNextPage,
  );

  return (
    <Card className="flex min-h-[28rem] flex-col overflow-hidden">
      <div className="border-b border-border p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold">{title}</h3>
            <p className="mt-1 text-xs text-muted-foreground">{description}</p>
          </div>
          <Badge variant="secondary" className="shrink-0">
            {selected.size} selected
          </Badge>
        </div>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <div className="relative min-w-0 flex-1">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`Search ${kind === "memory_spaces" ? "Memory Spaces" : kind}…`}
              aria-label={`Search ${kind === "memory_spaces" ? "Memory Spaces" : kind}`}
              className={cn("h-11 pl-9", query && "pr-11")}
            />
            {query ? (
              <button
                type="button"
                className="absolute right-0 top-0 flex h-11 w-11 cursor-pointer items-center justify-center text-muted-foreground hover:text-foreground"
                aria-label={`Clear ${kind === "memory_spaces" ? "Memory Spaces" : kind} search`}
                onClick={() => setQuery("")}
              >
                <X className="h-4 w-4" />
              </button>
            ) : null}
          </div>
          <Select
            value={membership}
            onValueChange={(value) =>
              setMembership(value as ContextConnectionMembershipFilter)
            }
          >
            <SelectTrigger
              className="h-11 w-full sm:w-40"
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
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {total} result{total === 1 ? "" : "s"}
          </span>
          <div className="flex flex-wrap gap-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11"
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
              className="min-h-11"
              disabled={selected.size === 0}
              onClick={() => setSelected(new Set())}
            >
              Clear selected
            </Button>
          </div>
        </div>
      </div>

      <div
        ref={listRef}
        className="max-h-[min(52dvh,32rem)] flex-1 divide-y divide-border overflow-y-scroll [scrollbar-gutter:stable]"
        data-testid={`${kind}-connection-list`}
        onScroll={(event) => {
          const list = event.currentTarget;
          if (
            hasNextPage &&
            list.scrollHeight - list.scrollTop - list.clientHeight <= 200
          ) {
            loadMore();
          }
        }}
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
        ) : items.length === 0 ? (
          <div className="flex min-h-48 flex-col items-center justify-center gap-2 p-4 text-center">
            <Search className="h-6 w-6 text-muted-foreground/60" />
            <p className="text-sm font-medium">No matching items</p>
            <p className="text-xs text-muted-foreground">
              Change the search or membership filter.
            </p>
          </div>
        ) : (
          items.map((item) => {
            const mutable = item.membershipMutable;
            const checkboxId = `context-${kind}-${item.id}`;
            const itemDescription = describeItem(item);
            return (
              <div
                key={item.id}
                className="flex min-h-16 items-center gap-2 [content-visibility:auto] [contain-intrinsic-size:0_64px]"
              >
                <label
                  htmlFor={checkboxId}
                  className={cn(
                    "flex min-h-16 min-w-0 flex-1 items-center gap-3 px-3 py-2 sm:px-4",
                    mutable ? "cursor-pointer" : "cursor-not-allowed opacity-75",
                  )}
                >
                  <Checkbox
                    id={checkboxId}
                    checked={selected.has(item.id)}
                    disabled={!mutable}
                    onCheckedChange={(checked) =>
                      updateSelection(setSelected, item.id, checked === true)
                    }
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium">{item.name}</span>
                      <Badge
                        variant={item.membership === "available" ? "outline" : "secondary"}
                        className="text-[10px]"
                      >
                        {describeMembership(item)}
                      </Badge>
                      {!mutable ? (
                        <Badge variant="outline" className="text-[10px]">
                          <Lock className="mr-1 h-3 w-3" /> Locked
                        </Badge>
                      ) : null}
                      {item.entityType === "memory" || item.entityType === "workspace" ? (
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
                    </span>
                    {itemDescription ? (
                      <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                        {itemDescription}
                      </span>
                    ) : null}
                  </span>
                </label>
                {item.entityType === "agent" && onPreviewAgent ? (
                  <Button
                    type="button"
                    size="sm"
                    variant={previewAgent?.id === item.id ? "secondary" : "ghost"}
                    className="mr-2 min-h-11 shrink-0 sm:mr-3"
                    aria-pressed={previewAgent?.id === item.id}
                    onClick={() => onPreviewAgent({ id: item.id, name: item.name })}
                  >
                    <Eye />
                    <span className="hidden sm:inline">Preview</span>
                    <span className="sr-only sm:hidden">Preview {item.name}</span>
                  </Button>
                ) : null}
              </div>
            );
          })
        )}
        <div ref={sentinelRef} className="h-px" aria-hidden="true" />
        {isFetchingNextPage ? (
          <div className="flex min-h-11 items-center justify-center gap-2 text-xs text-muted-foreground" role="status">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Loading more…
          </div>
        ) : null}
      </div>
    </Card>
  );
}

function EffectiveContextPreview({
  projectId,
  agent,
}: {
  projectId: string;
  agent: PreviewAgent | null;
}) {
  const preview = useContextConnectionsPreview(projectId, agent?.id ?? null);

  return (
    <Card className="overflow-hidden">
      <div className="border-b border-border p-4">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-primary" />
          <h3 className="text-base font-semibold">Effective knowledge</h3>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          This uses the same source rules and limit as an agent search.
        </p>
      </div>
      {!agent ? (
        <div className="flex min-h-36 flex-col items-center justify-center gap-2 p-4 text-center">
          <Bot className="h-7 w-7 text-muted-foreground/60" />
          <p className="text-sm font-medium">Choose an agent to preview</p>
          <p className="text-xs text-muted-foreground">
            Select Preview beside an agent.
          </p>
        </div>
      ) : preview.isPending ? (
        <div className="flex min-h-36 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading {agent.name}&apos;s knowledge…
        </div>
      ) : preview.isError ? (
        <div className="flex min-h-36 flex-col items-center justify-center gap-3 p-4 text-center">
          <p className="text-sm text-destructive">
            {preview.error instanceof Error
              ? preview.error.message
              : "Could not load the effective knowledge preview."}
          </p>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => void preview.refetch()}
          >
            Try again
          </Button>
        </div>
      ) : preview.data ? (
        <div className="space-y-4 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{agent.name}</span>
            <Badge variant={preview.data.agentLinkedToProject ? "secondary" : "destructive"}>
              {preview.data.agentLinkedToProject ? "In project" : "Outside project"}
            </Badge>
            {preview.data.runtimeSourceLimit.applied ? (
              <Badge variant="outline">
                Runtime source limit: {preview.data.runtimeSourceLimit.cap}
              </Badge>
            ) : null}
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="rounded-lg border border-border bg-muted/20 p-3">
              <h4 className="text-sm font-medium">Always available</h4>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Built-in providers remain available without a Fold connection.
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {preview.data.alwaysAvailable.map((provider) => (
                  <Badge key={provider.provider} variant="secondary">
                    {provider.label}
                  </Badge>
                ))}
              </div>
            </div>
            <div className="rounded-lg border border-border bg-muted/20 p-3">
              <h4 className="text-sm font-medium">Project skills</h4>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Uses this project&apos;s current skill visibility settings.
              </p>
              {preview.data.projectSkills.length === 0 ? (
                <p className="mt-2 text-xs text-muted-foreground">None</p>
              ) : (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {preview.data.projectSkills.slice(0, 8).map((skill) => (
                    <Badge key={`${skill.library}:${skill.name}`} variant="outline">
                      {skill.name} · {formatCode(skill.visibility)}
                    </Badge>
                  ))}
                  {preview.data.projectSkills.length > 8 ? (
                    <Button asChild size="sm" variant="ghost" className="min-h-11">
                      <Link to={PROJECT_MANAGE_SKILLS_ROUTE}>
                        +{preview.data.projectSkills.length - 8} more in Skills
                      </Link>
                    </Button>
                  ) : null}
                </div>
              )}
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
            <PreviewGroup
              title="Automatic"
              description="Used automatically in this project."
              items={preview.data.automatic}
            />
            <PreviewGroup
              title="Available on demand"
              description="Used when the agent narrows a search to these sources."
              items={preview.data.onDemand}
            />
            <PreviewGroup
              title="Unavailable"
              description="Excluded by membership, access, binding or source limits."
              items={preview.data.unavailable}
            />
          </div>
        </div>
      ) : null}
    </Card>
  );
}

function PreviewGroup({
  title,
  description,
  items,
}: {
  title: string;
  description: string;
  items: Array<ContextConnectionPreviewSource | ContextConnectionPreviewUnavailable>;
}) {
  return (
    <div className="rounded-lg border border-border bg-muted/20 p-3">
      <h4 className="text-sm font-medium">{title}</h4>
      <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      {items.length === 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">None</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {items.map((item) => {
            const rejected = "reason" in item ? item : null;
            const via = "via" in item ? item.via : null;
            return (
              <li
                key={`${item.sourceId ?? "missing"}:${item.resources.map((resource) => `${resource.entityType}:${resource.entityId}`).join(",") || item.name}:${rejected?.reason ?? via ?? "source"}`}
                className="rounded-lg bg-card px-3 py-2"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-medium">{item.name}</span>
                  {via ? (
                    <Badge variant="outline" className="text-[10px]">
                      {formatCode(via)}
                    </Badge>
                  ) : null}
                </div>
                {item.description ? (
                  <p className="mt-1 text-xs text-muted-foreground">{item.description}</p>
                ) : null}
                {rejected ? (
                  <p className="mt-1 text-xs text-destructive">
                    {formatCode(rejected.reason)}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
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
    <Alert variant={failures.length > 0 ? "destructive" : "default"}>
      {failures.length > 0 ? <AlertCircle className="h-4 w-4" /> : <Check className="h-4 w-4" />}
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

function SecondaryConnectionSection({
  projectId,
  kind,
  title,
  description,
  applyBulkUpdate,
  onRemove,
  disabled,
}: {
  projectId: string;
  kind: "workspaces" | "sources";
  title: string;
  description: string;
  applyBulkUpdate: (
    request: ContextConnectionsBulkUpdateRequest,
    action: string,
  ) => Promise<ContextConnectionsBulkUpdateResponse | null>;
  onRemove: (value: MembershipRemoval) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const Icon = kind === "workspaces" ? HardDrive : Brain;
  const idsKey = kind === "workspaces" ? "workspaceIds" : "sourceIds";

  const membershipRequest = useCallback(
    (action: "ensure" | "remove"): ContextConnectionsBulkUpdateRequest => ({
      project: projectId,
      [idsKey]: [...selected],
      membershipAction: action,
    }),
    [idsKey, projectId, selected],
  );

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <Card className="overflow-hidden">
        <CollapsibleTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            className="h-auto min-h-14 w-full justify-between rounded-none px-4 py-3 text-left"
          >
            <span className="flex min-w-0 items-center gap-3">
              <Icon className="h-4 w-4 shrink-0" />
              <span className="min-w-0">
                <span className="block text-sm font-medium">{title}</span>
                <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                  {description}
                </span>
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-2">
              {selected.size > 0 ? (
                <Badge variant="secondary">{selected.size} selected</Badge>
              ) : null}
              <ChevronDown
                className={cn("h-4 w-4 transition-transform", open && "rotate-180")}
              />
            </span>
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="space-y-3 border-t border-border p-3 sm:p-4">
            <ConnectionPicker
              projectId={projectId}
              kind={kind}
              title={title}
              description={description}
              selected={selected}
              setSelected={setSelected}
            />
            <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={selected.size === 0 || disabled}
                onClick={() =>
                  void applyBulkUpdate(
                    membershipRequest("ensure"),
                    `${title} membership`,
                  )
                }
              >
                <Check />
                Add selected to project
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 text-destructive hover:text-destructive"
                disabled={selected.size === 0 || disabled}
                onClick={() =>
                  onRemove({
                    request: membershipRequest("remove"),
                    title: `Remove selected ${title.toLowerCase()} from this project?`,
                    description:
                      kind === "workspaces"
                        ? "This removes the selected Workspaces from this project."
                        : "This disconnects the selected standalone Fold sources from this project.",
                  })
                }
              >
                <Unplug />
                Remove selected from project
              </Button>
            </div>
          </div>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}
