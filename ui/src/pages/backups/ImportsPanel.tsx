// "Import chosen items": the merge review. The operator picks what comes in
// from a backup into an instance in use, keeps or overwrites what is already
// here, maps projects and missing dependencies onto live ones, reviews the
// server's exact plan, and applies it. Nothing scales with the archive on the
// client: items are paged from `backup.import.items`, "select all" is a mode,
// and collisions share one default with per-item exceptions.

import { useCallback, useId, useMemo, useState } from "react";
import { AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { AgentPicker } from "@/components/AgentPicker";
import { PagedPicker } from "@/components/PagedPicker";
import { ProjectPicker } from "@/components/ProjectPicker";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { useProject } from "@/contexts/ProjectContext";
import {
  INSTANCE_ENTITY_TYPE,
  describeBackupError,
  useBackupApi,
  wholeBackupImportWords,
  type CollisionResolution,
  type EntityType,
  type ImportChatKind,
  type ImportItem,
  type ImportPlanResponse,
  type ImportPreviewSummary,
  type ImportResolutionV7,
  type ImportWarning,
} from "@/gateway/backupApi";
import { useAgentList } from "@/monitors/hooks";
import { ImportPoolLines } from "./ImportPoolLines";
import { ItemProblems } from "./restore/PreviewLists";
import { countedEntities } from "./restore/restore-state";
import {
  isPicked,
  pickedCount,
  selectAll,
  selectAllState,
  togglePicked,
  toSelectionMode,
  NOTHING_SELECTED,
  type PickerSelection,
} from "./selection";
import { usePagedList, useDebouncedValue } from "./usePagedList";
import { VirtualRows } from "./VirtualRows";
import type { AskReauth } from "./move-mount";

const PAGE_SIZE = 100;
const INSTANCE_KEY = `${INSTANCE_ENTITY_TYPE}:${INSTANCE_ENTITY_TYPE}`;

const TYPE_LABELS: Record<string, string> = {
  agent: "Agent",
  skill: "Skill",
  projectSkill: "Project skill",
  systemNote: "System note",
  workspace: "Workspace",
  job: "Job",
  flow: "Flow",
  flowProvider: "Flow provider",
  memorySystem: "Memory Space",
  scheduledTask: "Scheduled Task",
  contactList: "Contact list",
  chat: "Chat",
  projects: "Legacy project snapshot",
  instance: "Instance settings",
};

type ActionFilter = "all" | ImportItem["action"];

const CHAT_KIND_OPTIONS: ReadonlyArray<{
  kind: ImportChatKind;
  label: string;
  rowLabel: string;
  one: string;
  many: string;
}> = [
  { kind: "user", label: "User chats", rowLabel: "User chat", one: "user chat", many: "user chats" },
  { kind: "helper", label: "Helper chats", rowLabel: "Helper chat", one: "helper chat", many: "helper chats" },
  { kind: "cron", label: "Cron runs", rowLabel: "Cron run", one: "cron run", many: "cron runs" },
];

const CHAT_KIND_ROW_LABELS: Record<ImportChatKind, string> = {
  user: "User chat",
  helper: "Helper chat",
  cron: "Cron run",
};

const LEFT_OUT_KIND_ORDER: readonly ImportChatKind[] = ["cron", "helper", "user"];

function formatExcludedChatKinds(counts: Partial<Record<ImportChatKind, number>> | undefined): string | null {
  if (!counts) return null;
  const parts: string[] = [];
  for (const kind of LEFT_OUT_KIND_ORDER) {
    const count = counts[kind] ?? 0;
    if (count <= 0) continue;
    const option = CHAT_KIND_OPTIONS.find((item) => item.kind === kind);
    if (!option) continue;
    parts.push(`${count.toLocaleString()} ${count === 1 ? option.one : option.many}`);
  }
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function formatExcludedKindNames(kinds: readonly ImportChatKind[]): string | null {
  const parts = LEFT_OUT_KIND_ORDER.filter((kind) => kinds.includes(kind))
    .map((kind) => CHAT_KIND_OPTIONS.find((item) => item.kind === kind)?.many)
    .filter((label): label is string => Boolean(label));
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function itemKey(item: Pick<ImportItem, "type" | "id">): string {
  return `${item.type}:${item.id}`;
}

function describePlanWarning(warning: ImportWarning, projectName: (sourceProjectId: string) => string): string {
  if (warning.code === "project_home_unlinked") {
    const project = warning.sourceProjectId ? `‘${projectName(warning.sourceProjectId)}’` : "A project";
    return `${project} can't be created: its home Workspace is one already here that isn't added to the project, and a new project needs its home. Tick “add to project” on its home Workspace, or choose “Don't map it” there so a new Workspace is made.`;
  }
  if (warning.code === "fold_source_missing" || warning.code === "fold_source_ambiguous") {
    const sourceName = warning.sourceName?.trim();
    const sourceSlug = warning.foldProjectSlug?.trim();
    const source = sourceName
      ? `‘${sourceName}’${sourceSlug && sourceSlug !== sourceName ? ` (${sourceSlug})` : ""}`
      : sourceSlug
        ? `‘${sourceSlug}’`
        : "this archived source";
    if (warning.code === "fold_source_missing") {
      return `The import will skip the knowledge-source connection for ${source}: no matching Fold source exists on this installation.`;
    }
    const candidateCount = warning.candidateSourceIds?.length;
    const matches = candidateCount ? `${candidateCount} local Fold sources match it` : "more than one local Fold source matches it";
    return `The import will skip the knowledge-source connection for ${source}: ${matches}.`;
  }
  // The agent's card says the same (runtime `import-confirm-card.ts`): keep the words alike.
  const listed = warning.sourceName ?? "unnamed";
  const build = warning.neverBuilt ? "build it" : "build it again";
  if (warning.code === "contact_list_other_id") {
    return `The contact list ‘${listed}’ is already here under another id. A flow from this backup that uses it won't find it. Ask an agent to set the flow to the list that's here and ${build}.`;
  }
  if (warning.code === "flow_provider_other_id") {
    return `The flow provider ‘${listed}’ is already here under another id. A flow from this backup that uses it by its id won't find it. Ask an agent to set the flow to the provider that's here and ${build}.`;
  }
  if (warning.code === "flow_provider_new_id") {
    return `The flow provider ‘${listed}’ gets a new id here, because another provider already has its id. A flow from this backup that uses it by its id won't find it. Ask an agent to set the flow to ‘${listed}’ and ${build}.`;
  }
  if (warning.code === "agent_files_replaced") {
    return `${listed}'s own files, such as its role, and its skills are replaced by the backup's. That includes any file at the top of its workspace with the same name. Everything else in the workspace stays.`;
  }
  if (warning.code === "agent_joins_folder") {
    return `${listed} will work in a workspace that is already here. Of ${listed}'s own files, such as its role, and its skills, only what is missing there is added. Flows and Memory Spaces you import into that workspace are added or replaced as you chose for each.`;
  }
  if (warning.code === "agent_joins_replaced") {
    return `${listed} will work in a workspace that is already here. Files in it that are also in the backup are replaced, except where something else here stays.`;
  }
  if (warning.code === "flow_replaces_other") {
    const others = (warning.replacedFlows ?? []).map((flow) => `‘${flow}’`);
    const names = others.length > 1 ? `${others.slice(0, -1).join(", ")} and ${others[others.length - 1]}` : (others[0] ?? "");
    return `The flow ‘${listed}’ from this backup uses the same folder as ${others.length > 1 ? "other flows" : "another flow"} here, ${names}, and will replace ${others.length > 1 ? "them" : "it"}. To keep ${names}, choose “Keep what's here” for ‘${listed}’.`;
  }
  if (warning.code === "workspace_beside") {
    return `The backup's workspace ‘${listed}’ comes in as a workspace of its own, beside the one ${warning.agentName ?? "its agent"} uses here. Look there for the files it brings.`;
  }
  if (warning.code === "agent_shares_folder") {
    const other = warning.agentName ?? "unnamed";
    return `${listed} and ${other} use the same folder here. Overwriting ${listed} also replaces ${other}'s role and other files of its own.`;
  }
  if (warning.code === "workspace_is_memory") {
    return `‘${listed}’ is also the Memory Space ‘${warning.memoryName ?? "unnamed"}’ here, which this import doesn't replace. So no files from the backup are written there.`;
  }
  if (warning.code === "agent_in_memory") {
    return `${listed} works in the folder of the Memory Space ‘${warning.memoryName ?? "unnamed"}’, which this import doesn't replace. So ${listed}'s role, other files and skills from the backup aren't written there.`;
  }
  if (warning.code === "agent_stays") {
    return `${warning.agentName ?? "The agent"} stays as it is. So the backup's files for its role, knowledge and skills aren't written, nor any other file at the top of its workspace. The backup's other files for this workspace are written, except where something else here stays.`;
  }
  if (warning.code === "agent_memory_taken") {
    return `${warning.agentName ?? "An agent"} already has its own Memory Space here, ‘${warning.memoryName ?? "unnamed"}’, and an agent can have only one. To import the rest, leave out the Memory Space ‘${listed}’ from this backup.`;
  }
  if (warning.code === "orphan_agent") {
    const item = warning.entityKey ?? "An item";
    const agent = warning.dependencyKey?.replace(/^agent:/, "") || "a deleted agent";
    return `${item} comes in as it is (its agent ‘${agent}’ no longer exists).`;
  }
  if (warning.code === "unmapped_project" && warning.candidateProjects && warning.candidateProjects.length > 0) {
    const project = warning.sourceProjectId ? `‘${projectName(warning.sourceProjectId)}’` : "A project";
    const names = warning.candidateProjects.map((candidate) => `‘${candidate.name}’`).join(", ");
    return `${project} matches more than one project here (${names}); choose which project it goes into or create a new one.`;
  }
  return `${warning.code}: ${warning.entityKey ?? warning.sourceProjectId ?? "archive"}`;
}

/**
 * What a project row says will happen to it. Before the plan is reviewed, the
 * proposal; after, what the plan does, which is what the import does: a
 * project nothing chosen belongs to is not created, whatever was proposed.
 */
function projectMappingWords(
  mapping: ImportPreviewSummary["projectMappings"][number],
  selectedTarget: string | undefined,
  projects: ReadonlyArray<{ id: string }>,
  plan: ImportPlanResponse | null,
): string {
  const creating = selectedTarget !== undefined && !projects.some((project) => project.id === selectedTarget);
  if (creating) {
    if (!plan || plan.createdProjects.includes(mapping.sourceProjectId)) return "Will be created";
    return plan.accountPools?.defaultProjectChats.some((row) => row.sourceProjectId === mapping.sourceProjectId)
      ? "Won't be created: chats alone don't create a project"
      : "Won't be created: nothing you chose belongs to it";
  }
  if (mapping.status === "automatic") return "Matched";
  if (mapping.status === "create") return "Goes into the project you chose";
  return mapping.status === "suggested" ? "Suggested match" : "Several possible matches";
}

/** Splits a dependency key (`agent:abc`) into its type and id. */
function parseKey(key: string): { type: string; id: string } {
  const at = key.indexOf(":");
  return at < 0 ? { type: key, id: "" } : { type: key.slice(0, at), id: key.slice(at + 1) };
}

/**
 * A live item to use instead of one from the backup: the site's AgentPicker
 * for agents, and a paged picker over the instance's own items of that type
 * for everything else.
 */
function LiveTargetPicker({
  dependency,
  value,
  onChange,
}: {
  dependency: string;
  value: string | undefined;
  onChange: (targetId: string | null) => void;
}) {
  const api = useBackupApi();
  const agents = useAgentList();
  const { type } = parseKey(dependency);
  const label = `Existing ${(TYPE_LABELS[type] ?? type).toLowerCase()} for ${dependency}`;
  const KEEP = "__none__";
  if (type === "agent") {
    return (
      <AgentPicker
        agents={agents}
        value={value ?? KEEP}
        onChange={(next) => onChange(next === KEEP ? null : next)}
        placeholder="Use an existing agent"
        triggerClassName="h-8 max-w-64 sm:h-8"
        specialOption={{ value: KEEP, label: "Don't map it" }}
      />
    );
  }
  const scope = type === "skill" || type === "systemNote" ? ({ kind: "global" } as const) : ({ kind: "allProjects" } as const);
  return (
    <PagedPicker
      label={label}
      value={value ?? KEEP}
      onChange={(next) => onChange(next === KEEP ? null : next)}
      clearOption={{ value: KEEP, label: "Don't map it" }}
      placeholder={`Use an existing ${(TYPE_LABELS[type] ?? type).toLowerCase()}`}
      triggerClassName="max-w-64"
      loadPage={(query, cursor) =>
        api.listCandidates({ type: type as EntityType, scope, cursor, limit: 50, ...(query ? { query } : {}) })
      }
    />
  );
}

export default function ImportsPanel({
  importId,
  preview,
  askReauth,
  onApplied,
}: {
  importId: string;
  preview: ImportPreviewSummary;
  askReauth: AskReauth;
  /**
   * The runtime has taken the import and is applying it in the background.
   * Awaited, so the button says "Importing…" until the tab has moved on to
   * the running import rather than for the instant the request took.
   */
  onApplied: () => void | Promise<void>;
}) {
  const api = useBackupApi();
  const { projects } = useProject();
  const searchId = useId();
  const [actionFilter, setActionFilter] = useState<ActionFilter>("all");
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [excludedChatKinds, setExcludedChatKinds] = useState<ReadonlySet<ImportChatKind>>(() => new Set());
  const [query, setQuery] = useState("");
  const settledQuery = useDebouncedValue(query.trim());
  const [selection, setSelection] = useState<PickerSelection>(selectAll);
  const [defaultCollision, setDefaultCollision] = useState<CollisionResolution>("skip");
  const [exceptions, setExceptions] = useState<Record<string, CollisionResolution>>({});
  const [linkExisting, setLinkExisting] = useState<Set<string>>(new Set());
  const [entityIdMap, setEntityIdMap] = useState<Record<string, string>>({});
  const [projectIdMap, setProjectIdMap] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      preview.projectMappings
        .filter((mapping) => (mapping.status === "automatic" || mapping.status === "create") && mapping.targetProjectId)
        .map((mapping) => [mapping.sourceProjectId, mapping.targetProjectId as string]),
    ),
  );
  const [projectCreateNames, setProjectCreateNames] = useState<Record<string, string>>(() =>
    Object.fromEntries(preview.projects.map((project) => [project.sourceId, project.name])),
  );
  const [targetProjectId, setTargetProjectId] = useState("");
  const [reviewed, setReviewed] = useState<{ key: string; plan: ImportPlanResponse } | null>(null);
  const [working, setWorking] = useState<"plan" | "apply" | null>(null);

  const toggleChatKind = useCallback((kind: ImportChatKind) => {
    setExcludedChatKinds((current) => {
      const next = new Set(current);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  }, []);

  const exceptChatKinds = useMemo(
    () => LEFT_OUT_KIND_ORDER.filter((kind) => excludedChatKinds.has(kind)),
    [excludedChatKinds],
  );

  const filter = {
    ...(actionFilter !== "all" ? { action: actionFilter } : {}),
    ...(typeFilter !== "all" ? { type: typeFilter as EntityType } : {}),
    ...(exceptChatKinds.length > 0 ? { excludeChatKinds: exceptChatKinds } : {}),
    ...(settledQuery ? { query: settledQuery } : {}),
  };
  const list = usePagedList<ImportItem>({
    key: `${importId}|${JSON.stringify(filter)}`,
    fetchPage: (cursor) => api.importItems({ importId, cursor, limit: PAGE_SIZE, filter }),
    itemKey,
  });

  const totalItems = preview.counts.new + preview.counts.collision + preview.counts.missingDep;
  const chatTotal = preview.chatKindCounts
    ? preview.chatKindCounts.cron + preview.chatKindCounts.helper + preview.chatKindCounts.user
    : (preview.summary.counts.chat ?? 0);
  const hasChats = chatTotal > 0;
  const excludedChatsCount = useMemo(() => {
    if (exceptChatKinds.length === 0) return 0;
    if (preview.chatKindCounts) {
      return exceptChatKinds.reduce((sum, kind) => sum + (preview.chatKindCounts?.[kind] ?? 0), 0);
    }
    return exceptChatKinds.length === CHAT_KIND_OPTIONS.length ? chatTotal : 0;
  }, [chatTotal, exceptChatKinds, preview.chatKindCounts]);
  const eligibleTotal = Math.max(0, totalItems - excludedChatsCount);
  const typesPresent = useMemo(
    () => Object.entries(preview.summary.counts).filter(([, count]) => (count ?? 0) > 0).map(([type]) => type),
    [preview.summary.counts],
  );

  const resolution: ImportResolutionV7 = useMemo(() => {
    // The instance's own settings only ever arrive in a full restore into a
    // new instance, never through a merge.
    const mode = toSelectionMode(selection);
    const chosen =
      mode.mode === "all"
        ? { mode: "all" as const, except: [...new Set([...mode.except, ...(preview.fullRestore ? [INSTANCE_KEY] : [])])].sort() }
        : { mode: "some" as const, ids: mode.ids.filter((key) => key !== INSTANCE_KEY) };
    return {
      defaultCollision,
      ...(Object.keys(exceptions).length > 0 ? { collisionExceptions: exceptions } : {}),
      selection: chosen,
      ...(exceptChatKinds.length > 0 ? { exceptChatKinds } : {}),
      missingDeps: "skip",
      projectIdMap,
      projectCreateNames,
      entityIdMap,
      ...(targetProjectId ? { targetProjectId } : {}),
      linkExistingToProjects: [...linkExisting].sort(),
    };
  }, [defaultCollision, entityIdMap, exceptChatKinds, exceptions, linkExisting, preview.fullRestore, projectCreateNames, projectIdMap, selection, targetProjectId]);
  const planKey = JSON.stringify(resolution);
  const plan = reviewed?.key === planKey ? reviewed.plan : null;
  const mappingsIncomplete = preview.projectMappings.some((mapping) => !projectIdMap[mapping.sourceProjectId]);
  const picked = pickedCount(selection, eligibleTotal);
  const nothingPicked = picked === 0;
  const wholeBackupWords = plan?.wholeBackup
    ? wholeBackupImportWords([defaultCollision, ...Object.values(exceptions)], preview.counts.missingDep > 0)
    : null;

  const runPlan = async () => {
    setWorking("plan");
    try {
      const answer = await api.planImport({ importId, resolution });
      setReviewed({ key: planKey, plan: answer });
    } catch (err) {
      toast.error(describeBackupError(err));
    } finally {
      setWorking(null);
    }
  };

  const runApply = async () => {
    if (!plan) return;
    const reauth = await askReauth({
      title: "Import the chosen items",
      description:
        wholeBackupWords ??
        `${plan.counts.create} new, ${plan.counts.overwrite} overwritten, ${plan.counts.keep + plan.counts.skip} left as they are. Nothing else is changed or deleted.`,
      confirmLabel: "Import",
    });
    if (!reauth) return;
    setWorking("apply");
    try {
      await api.applyImport({ importId, resolution, planDigest: plan.planDigest, reauth });
      await onApplied();
    } catch (err) {
      toast.error(describeBackupError(err));
    } finally {
      setWorking(null);
    }
  };

  const setException = useCallback(
    (key: string, value: CollisionResolution) => {
      setExceptions((current) => {
        const next = { ...current };
        if (value === defaultCollision) delete next[key];
        else next[key] = value;
        return next;
      });
    },
    [defaultCollision],
  );

  const headerState = selectAllState(selection, eligibleTotal);
  const excludedSummary = preview.chatKindCounts
    ? formatExcludedChatKinds(
        Object.fromEntries(exceptChatKinds.map((kind) => [kind, preview.chatKindCounts?.[kind] ?? 0])),
      )
    : formatExcludedKindNames(exceptChatKinds);
  const allChatsLeftOut = hasChats && exceptChatKinds.length === CHAT_KIND_OPTIONS.length;
  const planExcludedSummary = formatExcludedChatKinds(plan?.excludedChatKinds);

  return (
    <div className="space-y-5" data-assist-surface="Backups › Import chosen items">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">Import chosen items</h2>
        <p className="text-sm text-muted-foreground">
          {preview.counts.new.toLocaleString()} new · {preview.counts.collision.toLocaleString()} already here ·{" "}
          {preview.counts.missingDep.toLocaleString()} missing something they need
          {preview.fullRestore ? " · this instance's own settings stay as they are" : ""}
        </p>
      </div>

      <ItemProblems preview={preview} />

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <div className="text-xs font-medium" id={`${searchId}-default`}>Items already here</div>
          <Select value={defaultCollision} onValueChange={(value) => setDefaultCollision(value as CollisionResolution)}>
            <SelectTrigger className="h-8 w-56 text-xs" aria-labelledby={`${searchId}-default`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="skip">Keep what's here</SelectItem>
              <SelectItem value="overwrite">Overwrite with the backup</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <div className="text-xs font-medium" id={`${searchId}-action`}>Show</div>
          <Select value={actionFilter} onValueChange={(value) => setActionFilter(value as ActionFilter)}>
            <SelectTrigger className="h-8 w-44 text-xs" aria-labelledby={`${searchId}-action`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Everything</SelectItem>
              <SelectItem value="new">New</SelectItem>
              <SelectItem value="collision">Already here</SelectItem>
              <SelectItem value="missing_dep">Missing something</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {typesPresent.length > 1 ? (
          <div className="space-y-1.5">
            <div className="text-xs font-medium" id={`${searchId}-type`}>Type</div>
            <Select value={typeFilter} onValueChange={setTypeFilter}>
              <SelectTrigger className="h-8 w-44 text-xs" aria-labelledby={`${searchId}-type`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Every type</SelectItem>
                {typesPresent.map((type) => (
                  <SelectItem key={type} value={type}>
                    {countedEntities(type, preview.summary.counts[type as EntityType] ?? 0)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        {hasChats ? (
          <div className="space-y-1.5" role="group" aria-labelledby={`${searchId}-chat-kinds`}>
            <div className="text-xs font-medium" id={`${searchId}-chat-kinds`}>Chats</div>
            <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1.5">
              {CHAT_KIND_OPTIONS.map(({ kind, label }) => {
                const included = !excludedChatKinds.has(kind);
                const count = preview.chatKindCounts?.[kind];
                return (
                  <label key={kind} className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap text-xs">
                    <Checkbox checked={included} onCheckedChange={() => toggleChatKind(kind)} />
                    <span>
                      {label}
                      {count !== undefined ? (
                        <span className="ml-1 text-muted-foreground">({count.toLocaleString()})</span>
                      ) : null}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        ) : null}
        <div className="min-w-48 flex-1 space-y-1.5">
          <label htmlFor={searchId} className="text-xs font-medium">Search</label>
          <Input id={searchId} type="search" value={query} onChange={(event) => setQuery(event.target.value)} className="h-8 text-xs" />
        </div>
      </div>

      <div className="flex min-h-8 flex-wrap items-center gap-3">
        <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <Checkbox
            checked={headerState}
            disabled={eligibleTotal === 0}
            onCheckedChange={() => setSelection(headerState === true ? NOTHING_SELECTED : selectAll())}
          />
          Select all ({eligibleTotal.toLocaleString()})
        </label>
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {picked === totalItems && !excludedSummary
            ? `All ${picked.toLocaleString()} selected`
            : `${picked.toLocaleString()} of ${totalItems.toLocaleString()} selected`}
          {excludedSummary ? ` · leaving out ${excludedSummary}` : ""}
        </span>
      </div>

      {list.error ? (
        <div role="alert" className="text-sm text-destructive">{list.error}</div>
      ) : list.loading && list.items.length === 0 ? (
        <div className="text-xs text-muted-foreground">Loading…</div>
      ) : list.items.length === 0 ? (
        <div className="text-xs text-muted-foreground">
          {allChatsLeftOut && (typeFilter === "chat" || chatTotal === totalItems) && !settledQuery && actionFilter === "all"
            ? "All chats are left out."
            : "No matches."}
        </div>
      ) : (
        <VirtualRows
          items={list.items}
          total={list.total}
          rowHeight={44}
          variableHeight
          getKey={(item: ImportItem) => itemKey(item)}
          hasMore={list.hasMore}
          loadingMore={list.loadingMore}
          onLoadMore={list.loadMore}
          label="Items in the backup"
          className="max-h-[28rem] rounded-lg bg-card shadow-surface overflow-hidden"
          renderRow={(item) => {
            const key = itemKey(item);
            const instance = item.type === INSTANCE_ENTITY_TYPE;
            const resolutionForItem = exceptions[key] ?? defaultCollision;
            return (
              <div className="space-y-1.5 border-b border-border/60 px-3 py-2">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  <label className="flex min-w-0 flex-1 items-center gap-3">
                    <Checkbox
                      checked={!instance && isPicked(selection, key)}
                      disabled={instance}
                      onCheckedChange={() => setSelection((current) => togglePicked(current, key))}
                    />
                    <span className="w-28 shrink-0 text-xs uppercase text-muted-foreground">
                      {item.type === "chat" && item.chatKind
                        ? CHAT_KIND_ROW_LABELS[item.chatKind]
                        : (TYPE_LABELS[item.type] ?? item.type)}
                    </span>
                    <span className="truncate">{item.name}</span>
                  </label>
                  {instance ? (
                    <span className="text-xs text-muted-foreground">Only a full restore into a new instance brings these.</span>
                  ) : item.action === "collision" ? (
                    <div className="flex items-center gap-2">
                      <Select value={resolutionForItem} onValueChange={(value) => setException(key, value as CollisionResolution)}>
                        <SelectTrigger className="h-8 w-40 text-xs" aria-label={`What to do with ${item.name}`}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="skip">Keep what's here</SelectItem>
                          <SelectItem value="overwrite">Overwrite</SelectItem>
                        </SelectContent>
                      </Select>
                      {resolutionForItem === "skip" ? (
                        <label className="flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
                          <Checkbox
                            checked={linkExisting.has(key)}
                            onCheckedChange={(checked) =>
                              setLinkExisting((current) => {
                                const next = new Set(current);
                                if (checked) next.add(key);
                                else next.delete(key);
                                return next;
                              })
                            }
                          />
                          add to project
                        </label>
                      ) : null}
                    </div>
                  ) : item.action === "missing_dep" ? (
                    <span className="text-xs text-destructive">
                      <AlertCircle className="mr-1 inline h-3 w-3" aria-hidden="true" />
                      missing something it needs
                    </span>
                  ) : (
                    <span className="text-xs text-[hsl(var(--tone-success-fg))]">new</span>
                  )}
                </div>
                {item.action === "missing_dep"
                  ? item.missing.map((dependency) => (
                      <div key={dependency} className="ml-8 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span className="min-w-40 truncate" title={dependency}>Needs {dependency}</span>
                        <LiveTargetPicker
                          dependency={dependency}
                          value={entityIdMap[dependency]}
                          onChange={(target) =>
                            setEntityIdMap((current) => {
                              const next = { ...current };
                              if (target) next[dependency] = target;
                              else delete next[dependency];
                              return next;
                            })
                          }
                        />
                      </div>
                    ))
                  : null}
                {item.addedBy === "dependency" && !instance ? (
                  <div className="ml-8 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span className="min-w-40 truncate" title={item.dependencyReason ?? undefined}>
                      {item.dependencyReason ?? "Required by another item"}
                    </span>
                    <LiveTargetPicker
                      dependency={key}
                      value={entityIdMap[key]}
                      onChange={(target) =>
                        setEntityIdMap((current) => {
                          const next = { ...current };
                          if (target) next[key] = target;
                          else delete next[key];
                          return next;
                        })
                      }
                    />
                    {entityIdMap[key] ? (
                      // Mapped onto an item already here: like a kept item, it joins the project only when ticked.
                      <label className="flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
                        <Checkbox
                          checked={linkExisting.has(key)}
                          onCheckedChange={(checked) =>
                            setLinkExisting((current) => {
                              const next = new Set(current);
                              if (checked) next.add(key);
                              else next.delete(key);
                              return next;
                            })
                          }
                        />
                        add to project
                      </label>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          }}
        />
      )}

      {(preview.projectMappings.length > 0 || preview.requiresTargetProject) && (
        <>
          <Separator />
          {preview.requiresTargetProject ? (
            <div className="space-y-1.5">
              <div className="text-sm font-medium">Project for the items in this older backup</div>
              <ProjectPicker projects={projects} value={targetProjectId || undefined} onChange={setTargetProjectId} placeholder="Choose a project…" triggerClassName="max-w-md" />
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <h3 className="text-sm font-medium">Projects</h3>
                <p className="text-xs text-muted-foreground">Same-name matches need your confirmation. A new project takes the name below.</p>
              </div>
              {preview.projectMappings.map((mapping) => {
                const source = preview.projects.find((project) => project.sourceId === mapping.sourceProjectId);
                const selectedTarget = projectIdMap[mapping.sourceProjectId];
                const creatable = !projects.some((project) => project.id === mapping.sourceProjectId);
                const creating = creatable && selectedTarget === mapping.sourceProjectId;
                return (
                  <div key={mapping.sourceProjectId} className="grid gap-2 rounded-lg bg-card shadow-surface p-3 sm:grid-cols-2">
                    <div>
                      <div className="text-sm font-medium">{source?.name ?? mapping.sourceProjectId}</div>
                      <div className="text-xs text-muted-foreground">{projectMappingWords(mapping, selectedTarget, projects, plan)}</div>
                    </div>
                    <div className="space-y-2">
                      <ProjectPicker
                        projects={projects}
                        value={selectedTarget}
                        disabled={mapping.status === "automatic"}
                        onChange={(value) => setProjectIdMap((current) => ({ ...current, [mapping.sourceProjectId]: value }))}
                        placeholder="Choose a target…"
                        specialOption={creatable ? { value: mapping.sourceProjectId, label: "Create a new project" } : undefined}
                      />
                      {creating ? (
                        <Input
                          value={projectCreateNames[mapping.sourceProjectId] ?? source?.name ?? ""}
                          onChange={(event) => setProjectCreateNames((current) => ({ ...current, [mapping.sourceProjectId]: event.target.value }))}
                          aria-label={`Name for the new project from ${source?.name ?? mapping.sourceProjectId}`}
                          className="h-8 text-xs"
                        />
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      <Separator />
      <div className="rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-3 text-sm">
        {plan ? (
          <div className="space-y-1">
            <div className="font-medium">Exact import plan</div>
            <div className="text-xs text-muted-foreground">
              {wholeBackupWords ?? (
                <>
                  {plan.counts.create} create · {plan.counts.overwrite} overwrite · {plan.counts.keep} use existing · {plan.counts.skip} skip ·{" "}
                  {plan.counts.memberships} project link{plan.counts.memberships === 1 ? "" : "s"} · {plan.counts.foldSourceConnections} knowledge-source connection
                  {plan.counts.foldSourceConnections === 1 ? "" : "s"}
                </>
              )}
            </div>
            {planExcludedSummary ? (
              <div className="text-xs text-muted-foreground">Leaves out {planExcludedSummary}.</div>
            ) : null}
            {plan.createdProjects.length > 0 ? (
              <div className="text-xs text-muted-foreground">
                New {plan.createdProjects.length === 1 ? "project" : "projects"}:{" "}
                {plan.createdProjects
                  .map((sourceId) => projectCreateNames[sourceId]?.trim() || preview.projects.find((project) => project.sourceId === sourceId)?.name || sourceId)
                  .join(", ")}
              </div>
            ) : null}
            <ImportPoolLines
              facts={plan.accountPools}
              fixedMatches={new Set(preview.projectMappings.flatMap((mapping) => (mapping.status === "automatic" ? [mapping.sourceProjectId] : [])))}
            />
            {plan.warnings.map((warning, index) => (
              <div key={`${warning.code}-${index}`} className={warning.blocking ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                {describePlanWarning(
                  warning,
                  (sourceId) => projectCreateNames[sourceId]?.trim() || preview.projects.find((project) => project.sourceId === sourceId)?.name || sourceId,
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-muted-foreground">Review the exact plan after choosing items, projects and what to do with items already here.</div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" onClick={() => void runPlan()} disabled={nothingPicked || mappingsIncomplete || working !== null || (preview.requiresTargetProject && !targetProjectId)}>
          {working === "plan" ? "Checking…" : plan ? "Plan reviewed" : "Review exact plan"}
        </Button>
        <Button
          onClick={() => void runApply()}
          disabled={!plan || working !== null || plan.warnings.some((warning) => warning.blocking)}
        >
          {working === "apply" ? "Importing…" : "Import"}
        </Button>
      </div>
    </div>
  );
}
