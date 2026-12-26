import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  FolderKanban,
  Monitor,
  RefreshCw,
  Server,
  SquareCode,
} from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import { AccountPoolChooser } from "@/components/pools/AccountPoolChooser";
import { CrossPayerPoolDialog, type CrossPayerRequest } from "@/components/pools/CrossPayerPoolDialog";
import {
  buildAgentCrossPayerRequest,
  ProjectPoolPolicyUnreadableError,
  projectsOutsidePool,
} from "@/components/pools/agent-pool-projects";
import { harnessInheritName, projectEffectivePoolId } from "@/components/pools/pool-chooser-model";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { ADMIN_ACTION_BUTTON_CLASS } from "@/components/settings/AdminSettingRow";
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
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { assignAgentAccountPool, DEFAULT_POOL_NAME, type AccountPool } from "@/gateway/accountPools";
import type {
  AvailableMachineOption,
  CoderEffectivePool,
  CoderProjectRef,
  CodersViewData,
  HarnessCoderOverviewRow,
} from "@/gateway/harnessManager";
import { useGateway } from "@/gateway/hooks";
import type { PoolFallback } from "@/gateway/poolContext";
import {
  getCachedProviderAccounts,
  loadProviderAccounts,
  type ProviderAccountsMap,
} from "@/gateway/providerAccounts";
import { chatsLeftBehindNote, computerInWords } from "@/lib/harness-move-words";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { PROJECT_ADVANCED_ROUTE } from "@/lib/project-routes";
import { cn } from "@/lib/utils";
import { agentsMonitor } from "@/monitors/instances";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { CoderSessionsList } from "./CoderSessionsList";
import { coderPaysWith, coderUnavailablePool, unavailablePoolLabel } from "./coder-pays-with";
import { useCoderSessionsMeta } from "./coder-session-why";
import { asksAboutStart, coderRowStart, coderStartAsks, type CoderStart } from "./coder-start-model";
import { CoderStartPill, CoderStartReason } from "./CoderStartStatus";
import { HarnessesSkeleton } from "./HarnessesSkeleton";
import {
  HARNESS_PILL_BASE,
  HARNESS_STATUS_MUTED_CLASS,
  HarnessLogo,
  NotAvailableYet,
  RunningChatsLink,
} from "./HarnessVisualParts";
import {
  settingsFaultAction,
  settingsFaultStops,
  settingsFaultTitle,
} from "./harness-settings-fault-words";
import { harnessPath, plural } from "./model";
import { ProjectHarnessAvailability } from "./ProjectHarnessAvailability";
import { useCoderStarts } from "./useCoderStarts";

const OWN_COMPUTER = "__arc__";
const ALL_PROJECTS = "__all__";

// Switch between the stacked card row and the 4-column table from the table's own width rather than the viewport:
// at 1280px with the chat side panel open, the table is ~672px wide while viewport `lg:` stays active, squeezing
// the Coder column beside the fixed tracks (11rem + 14.5rem + 6.25rem + gaps + padding = 576px). At 50rem (800px)
// the Coder column keeps at least 224px; narrower containers stack cleanly using the narrow row layout.
const CODER_GRID_CLASS =
  "[@container_coders-table_(min-width:50rem)]:grid [@container_coders-table_(min-width:50rem)]:grid-cols-[minmax(0,1.5fr)_11rem_14.5rem_6.25rem] [@container_coders-table_(min-width:50rem)]:items-center [@container_coders-table_(min-width:50rem)]:gap-3";

export type CoderProjectGroupView = {
  id: string;
  name: string;
  poolNote: string;
  coders: HarnessCoderOverviewRow[];
  /** A group whose coders can bill an account outside the chat's project: drawn as a warning. */
  warn?: boolean;
  /** A warned group's reasons, one line each, said once here rather than on every row. */
  notes?: string[];
};

export type CoderPayWarning = { id: "shared-sign-in" | "mixed-pools"; name: string; line: string };

const SHARED_ENDPOINT_NOTE = "Each project's chats follow the pool order above.";

/**
 * Attach `allowedPools` from already-loaded projects onto overview project refs without a new read.
 * Keeps any `allowedPools` already present on a ref and returns `data` untouched when nothing changes.
 */
export function enrichCodersDataWithProjects(
  data: CodersViewData,
  contextProjects: readonly { id: string; allowedPools?: string[] }[] | undefined,
): CodersViewData {
  if (!contextProjects || contextProjects.length === 0) return data;
  const allowedById = new Map<string, string[]>();
  for (const project of contextProjects) {
    if (Array.isArray(project.allowedPools)) {
      allowedById.set(project.id, project.allowedPools);
    }
  }
  if (allowedById.size === 0) return data;

  const enrichRef = (ref: CoderProjectRef): CoderProjectRef => {
    if (ref.allowedPools !== undefined) return ref;
    const allowed = allowedById.get(ref.id);
    return allowed !== undefined ? { ...ref, allowedPools: allowed } : ref;
  };

  let changed = false;
  const projects = data.projects.map((ref) => {
    const next = enrichRef(ref);
    if (next !== ref) changed = true;
    return next;
  });
  const coders = data.coders.map((coder) => {
    let coderChanged = false;
    const nextProjects = coder.projects.map((ref) => {
      const next = enrichRef(ref);
      if (next !== ref) coderChanged = true;
      return next;
    });
    if (!coderChanged) return coder;
    changed = true;
    return { ...coder, projects: nextProjects };
  });
  return changed ? { ...data, projects, coders } : data;
}

/**
 * Where Inherit lands when no one pool can be named. Short on purpose: the chooser cuts what doesn't fit its column,
 * and these words fit whole.
 */
const INHERIT_DEPENDS_ON_PROJECT: PoolFallback = { id: "", name: "depends on project", source: "default" };

/**
 * What clearing a coder's own pool lands on:
 * - A project is chosen in the filter, or the coder has just one: that project's pool; else
 *   `effectivePoolByProject[<project>]` unless its source is `"agent"`; else the harness's pool.
 *   The harness's pool, or its own account list, pays on a coding harness only, so the name adds the Default Pool on
 *   Arc (`harnessInheritName`).
 * - No project: the same steps for the Default Project.
 * - Several projects, none chosen: the shared pool if all have the same one, `"each project's pool"`
 *   if all have a pool (not all the same), `"depends on project"` if some have a pool and some have none, and the
 *   harness's pool as above if none has any.
 */
export function coderInheritTarget(params: {
  coder: HarnessCoderOverviewRow;
  selectedProject: CoderProjectRef | null;
  projectById: ReadonlyMap<string, CoderProjectRef>;
  pools: readonly AccountPool[];
}): PoolFallback {
  const { coder, selectedProject, projectById, pools } = params;
  const resolveProject = (ref: CoderProjectRef): CoderProjectRef => projectById.get(ref.id) ?? ref;
  const poolNameForProject = (proj: CoderProjectRef, poolId: string): string =>
    (poolId === proj.defaultPoolId ? proj.defaultPoolName : null) ??
    pools.find((p) => p.id === poolId)?.name ??
    poolId;

  const fallbackFromEffective = (eff: CoderEffectivePool | undefined): PoolFallback | null => {
    if (!eff || eff.source === "agent") return null;
    if (eff.unreadable) return { id: "", name: "Pool unavailable", source: "default" };
    if (eff.source === "legacy") {
      return { id: "", name: `Legacy account list, or ${DEFAULT_POOL_NAME} on Arc`, source: "default" };
    }
    if (eff.source === "harness" && eff.poolId) {
      return { id: eff.poolId, name: harnessInheritName(coder.harnessName, eff.poolId), source: "default" };
    }
    const name =
      eff.poolName ?? (eff.poolId ? (pools.find((p) => p.id === eff.poolId)?.name ?? eff.poolId) : null);
    if (!name) return null;
    return {
      id: eff.poolId ?? "",
      name,
      source: eff.source === "project" ? "project" : "default",
    };
  };

  const harnessFallback: PoolFallback = {
    id: "",
    name: harnessInheritName(coder.harnessName, null),
    source: "default",
  };

  // 1. A project is chosen in the filter, or the coder has just one.
  if (selectedProject || coder.projects.length === 1) {
    const singleProject = selectedProject ? resolveProject(selectedProject) : resolveProject(coder.projects[0]);
    const projPoolId = projectEffectivePoolId(singleProject);
    if (projPoolId) {
      return { id: projPoolId, name: poolNameForProject(singleProject, projPoolId), source: "project" };
    }
    const scopedEff =
      coder.effectivePoolByProject?.[singleProject.id] ??
      (!selectedProject && coder.projects.length === 1 ? coder.effectivePool : undefined);
    return fallbackFromEffective(scopedEff) ?? harnessFallback;
  }

  // 2. No project: same steps for the Default Project.
  if (coder.projects.length === 0) {
    const defaultProject = projectById.get(DEFAULT_PROJECT_ID);
    if (defaultProject) {
      const projPoolId = projectEffectivePoolId(defaultProject);
      if (projPoolId) {
        return { id: projPoolId, name: poolNameForProject(defaultProject, projPoolId), source: "project" };
      }
    }
    const defaultEff = coder.effectivePoolByProject?.[DEFAULT_PROJECT_ID] ?? coder.effectivePool;
    return fallbackFromEffective(defaultEff) ?? harnessFallback;
  }

  // 3. Several projects, none chosen: never read coder.effectivePool (which is for the Default Project).
  const resolvedProjects = coder.projects.map(resolveProject);
  const poolIds = resolvedProjects.map((p) => projectEffectivePoolId(p));
  if (poolIds[0] && poolIds.every((id) => id === poolIds[0])) {
    return {
      id: poolIds[0],
      name: poolNameForProject(resolvedProjects[0], poolIds[0]),
      source: "project",
    };
  }
  if (poolIds.every((id) => id === null)) {
    return harnessFallback;
  }
  if (poolIds.every((id) => id !== null)) {
    return {
      id: "",
      name: "each project's pool",
      source: "default",
    };
  }
  return INHERIT_DEPENDS_ON_PROJECT;
}

/**
 * Why a coder can bill an account outside the chat's project. A machine-signed-in coder pays from its computer's
 * account whatever the project, so being in more than one project mixes who pays. Any coder linked to projects with
 * different project pools mixes them too (no pool counts as one value). An endpoint coder in several projects that
 * share one pool, or have none, doesn't mix who pays, so it gets no warning.
 */
function coderPayWarnings(coder: HarnessCoderOverviewRow): CoderPayWarning[] {
  const out: CoderPayWarning[] = [];
  if (coder.transportMode === "machine-signed-in" && coder.projects.length > 1) {
    out.push({
      id: "shared-sign-in",
      name: "One sign-in, several projects",
      line: "This coder uses its computer's sign-in, so every project it's in pays from that account.",
    });
  }
  if (new Set(coder.projects.map((p) => projectEffectivePoolId(p))).size > 1) {
    out.push({
      id: "mixed-pools",
      name: "Projects with different pools",
      line: "Linked to projects that pay from different account pools. Keep each company's coders separate.",
    });
  }
  return out;
}

export function coderWarningText(coder: HarnessCoderOverviewRow, projectsUnreadable = false): string | null {
  const pay = coderPayWarnings(coder);
  if (pay.length > 0) return pay[0].name;
  const unavailable = coderUnavailablePool(coder, projectsUnreadable);
  if (unavailable) return unavailablePoolLabel(unavailable.settingsFault);
  return null;
}

export function countCoderWarnings(data: CodersViewData | null): number {
  if (!data) return 0;
  let count = 0;
  for (const coder of data.coders) {
    if (coderWarningText(coder, data.projectsUnreadable === true)) count += 1;
  }
  return count;
}

export function buildCoderGroups(data: CodersViewData): CoderProjectGroupView[] {
  if (data.coders.length === 0) return [];
  if (!data.overviewSupported) {
    return [
      {
        id: "all",
        name: "All coders",
        poolNote: "Project grouping: not available yet",
        coders: data.coders,
      },
    ];
  }

  if (data.projectsUnreadable) {
    return [{ id: "all", name: "All coders", poolNote: "Not grouped by project", coders: data.coders }];
  }

  const projectById = new Map<string, CoderProjectRef>();
  for (const p of data.projects) projectById.set(p.id, p);
  for (const c of data.coders) {
    for (const p of c.projects) {
      if (!projectById.has(p.id)) projectById.set(p.id, p);
    }
  }

  const byProject = new Map<string, HarnessCoderOverviewRow[]>();
  const byReasons = new Map<string, { reasons: CoderPayWarning[]; coders: HarnessCoderOverviewRow[] }>();
  const byReach = new Map<number, HarnessCoderOverviewRow[]>();
  const unassigned: HarnessCoderOverviewRow[] = [];

  for (const coder of data.coders) {
    const reasons = coderPayWarnings(coder);
    if (reasons.length > 0) {
      const key = reasons.map((r) => r.id).join("+");
      const entry = byReasons.get(key) ?? { reasons, coders: [] };
      entry.coders.push(coder);
      byReasons.set(key, entry);
    } else if (coder.projects.length > 1) {
      const list = byReach.get(coder.projects.length) ?? [];
      list.push(coder);
      byReach.set(coder.projects.length, list);
    } else if (coder.projects.length === 1) {
      const pid = coder.projects[0].id;
      const list = byProject.get(pid) ?? [];
      list.push(coder);
      byProject.set(pid, list);
    } else {
      unassigned.push(coder);
    }
  }

  const groups: CoderProjectGroupView[] = [];
  const projectIds = [...byProject.keys()].sort((a, b) => {
    const na = projectById.get(a)?.name ?? a;
    const nb = projectById.get(b)?.name ?? b;
    return na.localeCompare(nb);
  });

  for (const pid of projectIds) {
    const proj = projectById.get(pid);
    const projPoolId = projectEffectivePoolId(proj);
    const poolLabel = projPoolId
      ? ((projPoolId === proj?.defaultPoolId ? proj?.defaultPoolName : null) ??
        data.pools?.find((p) => p.id === projPoolId)?.name ??
        projPoolId)
      : null;
    groups.push({
      id: pid,
      name: proj?.name ?? pid,
      poolNote: poolLabel
        ? `Project pool: ${poolLabel}`
        : "No project pool. Falls back to the coder or harness default",
      coders: byProject.get(pid) ?? [],
    });
  }

  // One group per set of reasons, so each reason is said once, in its group's header.
  for (const [key, { reasons, coders }] of byReasons) {
    groups.push({
      id: key,
      name: reasons.length > 1 ? "One sign-in, projects with different pools" : reasons[0].name,
      poolNote: reasons.map((r) => r.line).join(" "),
      notes: reasons.map((r) => r.line),
      coders,
      warn: true,
    });
  }

  const projectCount = projectById.size;
  for (const reach of [...byReach.keys()].sort((a, b) => b - a)) {
    const everywhere = reach >= projectCount;
    groups.push({
      id: everywhere ? "in-every-project" : `in-${reach}-projects`,
      name: everywhere ? "In every project" : `In ${reach} projects`,
      poolNote: SHARED_ENDPOINT_NOTE,
      coders: byReach.get(reach) ?? [],
    });
  }

  if (unassigned.length > 0) {
    groups.push({
      id: "unassigned",
      name: "Unassigned",
      poolNote: "No project assigned. Works in the Default Project unless a chat is in another project.",
      coders: unassigned,
    });
  }

  return groups;
}

function formatMachineLabel(machine: string | null): string {
  return machine ?? "local";
}

/** The computer a coder would leave, in words; null for one on its computer's own sign-in with no computer set. */
function computerItLeaves(coder: HarnessCoderOverviewRow): string | null {
  return coder.machine === null && coder.transportMode === "machine-signed-in" ? null : computerInWords(coder.machine);
}

type ComputerSeats = { name: string; running: number; limit: number | null };

/**
 * Seats belong to a computer, not a coder: every coder on one computer reads the same `machine:<name>` seat count, so
 * the tab says each computer's once, busiest first, instead of repeating it on every coder's row.
 */
function computerSeats(coders: readonly HarnessCoderOverviewRow[]): ComputerSeats[] {
  const byComputer = new Map<string, ComputerSeats>();
  for (const coder of coders) {
    const name = formatMachineLabel(coder.machine);
    if (!coder.seat || byComputer.has(name)) continue;
    byComputer.set(name, { name, running: coder.seat.running, limit: coder.seat.limit ?? null });
  }
  return [...byComputer.values()].sort((a, b) => b.running - a.running || a.name.localeCompare(b.name));
}

function machineOptionsForCoder(
  available: readonly AvailableMachineOption[],
  currentMachine: string | null,
): Array<{ value: string; label: string }> {
  const seen = new Set<string>();
  const out: Array<{ value: string; label: string }> = [
    { value: OWN_COMPUTER, label: "local (Arc's computer)" },
  ];
  for (const opt of available) {
    if (opt.kind === "local" || opt.name === "local") continue;
    if (seen.has(opt.name)) continue;
    seen.add(opt.name);
    out.push({ value: opt.name, label: opt.name });
  }
  if (currentMachine && !seen.has(currentMachine)) {
    out.push({ value: currentMachine, label: currentMachine });
  }
  return out;
}

/**
 * Coders tab on Admin > Harnesses (`/admin/harnesses`):
 * Every coding agent grouped by project, showing its harness, an inline picker for the
 * computer its new chats start on (`agent.harness.set`), what pays for it (inline AccountPoolChooser or
 * machine sign-in), optional seat readout, and live running chats link.
 */
export function CodersTab({
  data: rawData,
  loading,
  error,
  reload,
}: {
  data: CodersViewData | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
}) {
  const gw = useGateway();
  const projectCtx = useProjectOptional();
  const data = useMemo(
    () => (rawData ? enrichCodersDataWithProjects(rawData, projectCtx?.projects) : null),
    [rawData, projectCtx?.projects],
  );
  const [projectFilter, setProjectFilter] = useState<string>(ALL_PROJECTS);
  const [busyMachineAgent, setBusyMachineAgent] = useState<string | null>(null);
  const [pendingMove, setPendingMove] = useState<{
    coder: HarnessCoderOverviewRow;
    nextMachine: string | null;
  } | null>(null);
  const [busyPoolAgent, setBusyPoolAgent] = useState<string | null>(null);
  const [pendingPool, setPendingPool] = useState<{
    agentId: string;
    poolId: string;
    request: CrossPayerRequest;
  } | null>(null);

  const projectById = useMemo(() => {
    const map = new Map<string, CoderProjectRef>();
    for (const p of data?.projects ?? []) map.set(p.id, p);
    for (const c of data?.coders ?? []) {
      for (const p of c.projects) {
        if (!map.has(p.id)) map.set(p.id, p);
      }
    }
    return map;
  }, [data]);

  // With the projects unread nothing says which coders a project has, so there is no project to pick.
  const projectsUnreadable = data?.projectsUnreadable === true;
  const sortedProjects = useMemo(
    () => (projectsUnreadable ? [] : [...(data?.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name))),
    [data?.projects, projectsUnreadable],
  );

  const activeProjectFilter =
    !projectsUnreadable && projectFilter !== ALL_PROJECTS && projectById.has(projectFilter)
      ? projectFilter
      : ALL_PROJECTS;

  const selectedProject =
    activeProjectFilter !== ALL_PROJECTS ? (projectById.get(activeProjectFilter) ?? null) : null;

  const filteredData = useMemo<CodersViewData | null>(() => {
    if (!data) return null;
    if (activeProjectFilter === ALL_PROJECTS) return data;
    return {
      ...data,
      coders: data.coders.filter((c) => c.projects.some((p) => p.id === activeProjectFilter)),
    };
  }, [data, activeProjectFilter]);

  const groups = useMemo(() => (filteredData ? buildCoderGroups(filteredData) : []), [filteredData]);
  const seats = useMemo(() => computerSeats(data?.coders ?? []), [data]);
  const visibleCoders = useMemo(() => filteredData?.coders ?? [], [filteredData]);
  const totalRunning = useMemo(
    () => visibleCoders.reduce((sum, c) => sum + c.runningCount, 0),
    [visibleCoders],
  );
  const pickedProjectId = selectedProject?.id;
  const startAsks = useMemo(() => coderStartAsks(data?.coders ?? [], pickedProjectId), [data, pickedProjectId]);
  const coderStarts = useCoderStarts(startAsks);
  const availableForNewCount = useMemo(
    () =>
      visibleCoders.filter((c) => {
        if (c.runningCount > 0 || !c.machineOnline) return false;
        if (asksAboutStart(c)) {
          return coderRowStart(c, pickedProjectId, coderStarts, projectsUnreadable)?.state === "starts";
        }
        if (c.transportMode !== "endpoint-routed") return true;
        const paysWith = coderPaysWith({ coder: c, selectedProject, projectsUnreadable });
        return !paysWith.unavailable && !paysWith.unavailableInSome && !paysWith.unknown;
      }).length,
    [visibleCoders, selectedProject, projectsUnreadable, pickedProjectId, coderStarts],
  );
  const onlineComputersCount = useMemo(
    () => (data?.availableMachines ?? []).filter((m) => m.online).length,
    [data?.availableMachines],
  );

  // One bounded `sessions.list({ keys })` call for visible live sessions; routing.test stays lazy on expand.
  const visibleSessionKeys = useMemo(
    () => visibleCoders.flatMap((c) => c.runningSessions.map((s) => s.sessionKey)),
    [visibleCoders],
  );
  const { rowsByKey: sessionMetaByKey, error: sessionMetaError } = useCoderSessionsMeta(visibleSessionKeys);
  const [providerAccounts, setProviderAccounts] = useState<ProviderAccountsMap | null>(() =>
    getCachedProviderAccounts(),
  );
  useEffect(() => {
    if (visibleSessionKeys.length === 0) return;
    const cached = getCachedProviderAccounts();
    if (cached) {
      setProviderAccounts(cached);
      return;
    }
    let cancelled = false;
    void loadProviderAccounts(gw)
      .then((loaded) => {
        if (!cancelled && loaded) setProviderAccounts(loaded);
      })
      .catch(() => {
        /* best effort human account labels */
      });
    return () => {
      cancelled = true;
    };
  }, [gw, visibleSessionKeys.length]);

  const requestMoveMachine = (coder: HarnessCoderOverviewRow, nextValue: string) => {
    const nextMachine = nextValue === OWN_COMPUTER ? null : nextValue;
    if (nextMachine === coder.machine) return;
    setPendingMove({ coder, nextMachine });
  };

  const commitMoveMachine = async (coder: HarnessCoderOverviewRow, nextMachine: string | null) => {
    setBusyMachineAgent(coder.agentId);
    try {
      // Preserve the coder's current mayChange explicitly so moving to another Sidekick machine
      // does not trigger runtime/src/agents/agent-harness/creation.ts's silent downgrade from
      // "anything" to "folder" when scope fields are omitted.
      const patch = { machine: nextMachine, mayChange: coder.mayChange };
      const res = await gw.request("agent.harness.set", { agentId: coder.agentId, harness: patch });
      if (!res?.ok) {
        const msg =
          (res?.payload as { message?: string } | undefined)?.message ??
          (res?.error as { message?: string } | undefined)?.message;
        throw new Error(msg ?? "Could not change the computer.");
      }
      try {
        agentsMonitor.refresh();
      } catch {
        /* monitor may not be started in isolated views */
      }
      await reload();
      toast.success(`${coder.name}'s new chats start on ${computerInWords(nextMachine)}.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMachineAgent(null);
    }
  };

  const commitPool = async (agentId: string, coderName: string, poolId: string | null) => {
    setBusyPoolAgent(agentId);
    try {
      await assignAgentAccountPool(gw, { agentId, poolId });
      await reload();
      toast.success(
        poolId === null
          ? `${coderName} no longer has a pool of its own.`
          : `${coderName}'s account pool updated.`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update the coder's account pool.");
    } finally {
      setBusyPoolAgent(null);
    }
  };

  const handlePickPool = async (coder: HarnessCoderOverviewRow, poolId: string | null) => {
    if (!data || poolId === coder.agentPoolId) return;
    if (poolId === null) {
      await commitPool(coder.agentId, coder.name, null);
      return;
    }
    setBusyPoolAgent(coder.agentId);
    const projectNames = new Map<string, string>();
    for (const p of data.projects) {
      if (p.id && p.name?.trim()) projectNames.set(p.id, p.name.trim());
    }
    for (const p of coder.projects) {
      if (p.id && p.name?.trim()) projectNames.set(p.id, p.name.trim());
    }
    for (const p of projectCtx?.projects ?? []) {
      if (p.id && p.name?.trim()) projectNames.set(p.id, p.name.trim());
    }
    let outside: Awaited<ReturnType<typeof projectsOutsidePool>>;
    try {
      outside = await projectsOutsidePool(gw, { agentId: coder.agentId, poolId, projectNames });
    } catch (err) {
      setBusyPoolAgent(null);
      toast.error(
        err instanceof ProjectPoolPolicyUnreadableError
          ? err.message
          : `Could not check which projects ${coder.name} works in, so its pool was not changed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    setBusyPoolAgent(null);
    if (outside.length === 0) {
      await commitPool(coder.agentId, coder.name, poolId);
      return;
    }
    setPendingPool({
      agentId: coder.agentId,
      poolId,
      request: buildAgentCrossPayerRequest({ poolId, pools: data.pools, outside }),
    });
  };

  if (loading && !data) {
    return <HarnessesSkeleton />;
  }

  if (!data && error) {
    return (
      <div role="alert">
        <EmptyState
          size="lg"
          icon={AlertCircle}
          title="Coders could not be loaded"
          description={error}
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ADMIN_ACTION_BUTTON_CLASS}
              onClick={() => void reload()}
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Try again
            </Button>
          }
        />
      </div>
    );
  }

  if (!data || data.coders.length === 0) {
    return (
      <EmptyState
        size="lg"
        icon={SquareCode}
        title="No coding agents yet"
        description="Coding agents running on Claude Code, Codex, Antigravity CLI, or another harness appear here once created."
        action={
          <Button asChild size="sm" variant="outline" className={ADMIN_ACTION_BUTTON_CLASS}>
            <Link to="/agents">Open Agents</Link>
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-3" data-admin-harnesses-tab="coders" data-assist-surface="Admin › Harnesses › Coders">
      {error ? (
        <Notice role="status" tone="warning" accent>
          <AlertCircle aria-hidden="true" />
          <NoticeText>{error} What is shown is from the last answer.</NoticeText>
          <NoticeEnd>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ADMIN_ACTION_BUTTON_CLASS}
              onClick={() => void reload()}
            >
              Try again
            </Button>
          </NoticeEnd>
        </Notice>
      ) : null}

      {projectsUnreadable ? (
        <Notice role="status" tone="warning" accent data-coders-projects-unreadable>
          <AlertCircle aria-hidden="true" />
          <NoticeText>
            The projects couldn't be read, so coders aren't grouped by project, and a project's own pool isn't shown.
          </NoticeText>
          <NoticeEnd>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ADMIN_ACTION_BUTTON_CLASS}
              onClick={() => void reload()}
            >
              Try again
            </Button>
          </NoticeEnd>
        </Notice>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-medium text-foreground tabular-nums">
            {plural(visibleCoders.length, "coder")} · {totalRunning} running now
          </span>
          {availableForNewCount > 0 ? (
            <>
              <span className="hidden sm:inline" aria-hidden="true">
                ·
              </span>
              <span className="tabular-nums" data-coders-available-count>
                {availableForNewCount} available for new sessions
              </span>
            </>
          ) : null}
          <span className="hidden sm:inline" aria-hidden="true">
            ·
          </span>
          <span>Pool order: session → coder, if the project allows it → project → harness</span>
          {seats.length > 0 ? (
            <>
              <span className="hidden sm:inline" aria-hidden="true">
                ·
              </span>
              <span data-coders-seats>
                Seats:{" "}
                {seats.map((computer, index) => (
                  <span key={computer.name}>
                    {index > 0 ? " · " : ""}
                    <span className="font-medium text-foreground">{computer.name}</span>{" "}
                    <span className="tabular-nums">
                      {computer.limit !== null
                        ? `${computer.running} of ${computer.limit} running`
                        : `${computer.running} running`}
                    </span>
                  </span>
                ))}
                {seats.every((computer) => computer.limit === null) ? " (no limits set)" : ""}
              </span>
            </>
          ) : null}
        </div>

        {sortedProjects.length > 0 ? (
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-xs text-muted-foreground">Project view:</span>
            <Select value={activeProjectFilter} onValueChange={setProjectFilter}>
              <SelectTrigger
                aria-label="Filter coders by project"
                data-coders-project-filter=""
                className="h-8 w-44 rounded-lg text-xs [@media(pointer:coarse)]:min-h-11"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_PROJECTS}>All projects</SelectItem>
                {sortedProjects.map((project) => (
                  <SelectItem key={project.id} value={project.id}>
                    {project.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
      </div>

      {selectedProject ? (() => {
        const projectPoolId = projectEffectivePoolId(selectedProject);
        const matchedProjectPool = projectPoolId
          ? data.pools.find((p) => p.id === projectPoolId)
          : undefined;
        const projectPoolDeleted = Boolean(
          projectPoolId && data.poolsSupported && data.pools.length > 0 && !matchedProjectPool,
        );
        const projectPoolName = projectPoolId
          ? ((projectPoolId === selectedProject.defaultPoolId ? selectedProject.defaultPoolName : null) ??
            matchedProjectPool?.name ??
            projectPoolId)
          : null;
        return (
          <div
            data-coders-available-for-project={selectedProject.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[hsl(var(--tile-chip))] px-3.5 py-2.5 text-xs"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <FolderKanban className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="font-medium text-foreground">
                Available for new sessions in {selectedProject.name}:
              </span>
              <span className="text-muted-foreground">
                {projectPoolDeleted ? (
                  <>
                    <Link
                      to="/admin/accounts"
                      data-project-filter-pool-link
                      className="inline-flex items-center gap-0.5 rounded-sm font-medium text-[hsl(var(--tone-warning-fg))] underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
                    >
                      Pool unavailable ({projectPoolName})
                      <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                    </Link>
                  </>
                ) : projectPoolId && projectPoolName ? (
                  <>
                    Pool{" "}
                    <Link
                      to={`/admin/accounts?pool=${encodeURIComponent(projectPoolId)}`}
                      data-project-filter-pool-link
                      className="inline-flex items-center gap-0.5 rounded-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
                    >
                      {projectPoolName}
                      <ArrowUpRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                    </Link>
                  </>
                ) : (
                  "No project pool (uses coder or harness default)"
                )}
                {onlineComputersCount > 0
                  ? ` · ${plural(onlineComputersCount, "online computer")}`
                  : " · No online computers"}
              </span>
              <Link
                to={PROJECT_ADVANCED_ROUTE}
                onClick={() => projectCtx?.setSelectedProjectId(selectedProject.id)}
                data-project-filter-settings-link
                className="inline-flex items-center rounded-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
              >
                Project pool settings
              </Link>
            </div>
            <span className="text-muted-foreground">Filter only — changes nothing on the project</span>
            <ProjectHarnessAvailability
              key={selectedProject.id}
              projectId={selectedProject.id}
              data={data}
              coderStarts={coderStarts}
              poolName={projectPoolName}
              allowedPools={selectedProject.allowedPools}
            />
          </div>
        );
      })() : null}

      {selectedProject && groups.length === 0 ? (
        <div className={SECTION_LIST_CLASS} data-coders-empty-filter={selectedProject.id}>
          <EmptyState
            icon={SquareCode}
            title={`No coding agents linked to ${selectedProject.name}`}
            description="Showing this project is a filter only. New chats can still run on any allowed harness in the project's pool."
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={ADMIN_ACTION_BUTTON_CLASS}
                onClick={() => setProjectFilter(ALL_PROJECTS)}
              >
                Show all projects
              </Button>
            }
          />
        </div>
      ) : (
        <div
          data-coders-table=""
          className={cn(SECTION_LIST_CLASS, "divide-y-0 overflow-hidden [container-name:coders-table] [container-type:inline-size]")}
        >
          <div
            className={cn(
              "hidden border-b border-border/70 px-4 py-2 text-xs font-medium text-muted-foreground",
              CODER_GRID_CLASS,
            )}
            aria-hidden="true"
          >
            <span>Coder</span>
            <span>Machine</span>
            <span>Pays with</span>
            <span className="text-right">Status</span>
          </div>

          {groups.map((group) => (
            <section
              key={group.id}
              aria-labelledby={`coder-group-${group.id}`}
              data-coder-group={group.id}
              className="border-b border-border/70 last:border-b-0"
            >
              <div
                className={cn(
                  "flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-4 py-1.5 text-xs",
                  group.warn
                    ? "bg-[color-mix(in_srgb,hsl(var(--tone-warning))_10%,hsl(var(--card)))]"
                    : "bg-[hsl(var(--background)/0.45)]",
                )}
              >
                <div className="flex items-center gap-2">
                  {group.warn ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--tone-warning-fg))]" aria-hidden="true" />
                  ) : null}
                  <h2 id={`coder-group-${group.id}`} className="font-semibold text-foreground">
                    {group.name}
                  </h2>
                  <span className="text-muted-foreground tabular-nums">{group.coders.length}</span>
                </div>
                {group.notes ? (
                  <div className="flex flex-col items-end gap-0.5 text-right font-medium text-[hsl(var(--tone-warning-fg))]">
                    {group.notes.map((line) => (
                      <span key={line} data-coder-group-note>
                        {line}
                      </span>
                    ))}
                  </div>
                ) : (
                  <span className="text-muted-foreground">{group.poolNote}</span>
                )}
              </div>

              <ul aria-label={`${group.name} coders`} className="divide-y divide-border/60">
                {group.coders.map((coder) => {
                  const MachineIcon = coder.machineKind === "local" ? Server : Monitor;
                  const payWarnings = coderPayWarnings(coder);
                  const paysWith = coderPaysWith({ coder, selectedProject, projectsUnreadable });
                  const paysWithTitle = paysWith.perProject?.join("\n");
                  // Under the chooser, which names no pool itself; without one the name already stands above.
                  const paysWithNote = paysWith.from || (data.poolsSupported ? paysWith.name : undefined);
                  // In the chooser's place when the pools can't be listed. The line under it gives the reason.
                  const paysWithHeading = paysWith.unavailable ? unavailablePoolLabel(undefined) : paysWith.name;
                  const endpointPoolUnavailable = coder.transportMode === "endpoint-routed" && paysWith.unavailable;
                  const settingsFault = coder.transportMode === "endpoint-routed" ? paysWith.settingsFault : undefined;
                  const settingsFaultLink = settingsFault ? (
                    <Link
                      to={harnessPath(coder.harnessId)}
                      data-coder-settings-fault={coder.agentId}
                      className="inline-flex items-center underline underline-offset-2 [@media(pointer:coarse)]:min-h-11"
                    >
                      {settingsFaultAction(settingsFault, true)}
                    </Link>
                  ) : null;
                  // When only some of its projects meet the fault, or which ones do isn't known, the row names no fault in
                  // place of the pool, so it says it here: the group header can take the chip's place, and a phone has no hover.
                  const settingsFaultInSome =
                    settingsFault && !paysWith.unavailable
                      ? `${settingsFaultTitle(coder.harnessName, settingsFault, true)}.`
                      : null;
                  // With a project picked, another project's unreadable pool is not this row's warning.
                  const warning =
                    selectedProject && payWarnings.length === 0
                      ? endpointPoolUnavailable
                        ? unavailablePoolLabel(settingsFault)
                        : null
                      : coderWarningText(coder, projectsUnreadable);
                  // A pay warning is said once, in the group header; only a pool that can't be read keeps a row chip.
                  const rowChip = payWarnings.length === 0 ? warning : null;
                  const machineLabel = formatMachineLabel(coder.machine);
                  const machineOptions = machineOptionsForCoder(data.availableMachines, coder.machine);
                  const projectNames =
                    coder.projects.length > 1 ? coder.projects.map((p) => p.name).join(", ") : undefined;
                  // Under an "In every project" or "In N projects" heading the group already says where it is.
                  const projectsNote =
                    group.id === "in-every-project" || /^in-\d+-projects$/.test(group.id) ? undefined : projectNames;
                  const firstSessionKey = coder.runningSessions[0]?.sessionKey;

                  const inheritTarget: PoolFallback = projectsUnreadable
                    ? INHERIT_DEPENDS_ON_PROJECT
                    : coderInheritTarget({
                        coder,
                        selectedProject,
                        projectById,
                        pools: data.pools,
                      });

                  const signInProvenance = coder.machineSignIn
                    ? payWarnings.some((w) => w.id === "shared-sign-in")
                      ? `${machineLabel} sign-in`
                      : coder.machineSignIn.storeId?.startsWith("home:")
                        ? `${machineLabel} · ~/${coder.machineSignIn.storeId.slice("home:".length)}`
                        : `${machineLabel} · Isolated store`
                    : `${machineLabel} sign-in`;

                  const machineBusy = busyMachineAgent === coder.agentId;
                  const poolBusy = busyPoolAgent === coder.agentId;

                  const start = asksAboutStart(coder)
                    ? coderRowStart(coder, pickedProjectId, coderStarts, projectsUnreadable)
                    : undefined;
                  // The same status as an Antigravity coder's when only some of its projects would refuse a new chat, or
                  // when its projects can't be read.
                  const poolStart: CoderStart | undefined =
                    coder.transportMode !== "endpoint-routed" || !coder.machineOnline
                      ? undefined
                      : paysWith.unknown
                        ? {
                            state: "unknown",
                            reason: "Arc couldn't read which projects this coder is in, so a new chat may be refused.",
                          }
                        : paysWith.unavailableInSome
                          ? {
                              state: "depends-on-project",
                              reason: settingsFaultInSome ?? "Its account pool can't be read.",
                            }
                          : undefined;
                  // Not said again under the row when "Pays with" already says it.
                  const poolStartSaid = paysWith.unknown || settingsFaultInSome !== null;

                  const statusReadout =
                    coder.runningCount > 0 ? (
                      <RunningChatsLink
                        count={coder.runningCount}
                        label={`chats for ${coder.name}`}
                        firstSessionKey={firstSessionKey}
                        fallbackHarnessId={coder.harnessId}
                      />
                    ) : !coder.machineOnline ? (
                      <span
                        title={`${machineLabel} is offline. Reconnect it or choose another computer.`}
                        className={cn(HARNESS_PILL_BASE, availabilityToneClasses("automatic"))}
                      >
                        Offline
                      </span>
                    ) : asksAboutStart(coder) ? (
                      <CoderStartPill start={start} />
                    ) : endpointPoolUnavailable ? (
                      <span
                        title={
                          settingsFault
                            ? `${settingsFaultTitle(coder.harnessName, settingsFault, true)}. ${settingsFaultStops(coder.harnessName, settingsFault, true)}`
                            : "Account pool is unavailable. Fix the pool before starting new sessions."
                        }
                        className={cn(HARNESS_PILL_BASE, availabilityToneClasses("automatic"))}
                      >
                        Unavailable
                      </span>
                    ) : poolStart ? (
                      <CoderStartPill start={poolStart} />
                    ) : (
                      <span
                        title="Available for new sessions"
                        className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS)}
                      >
                        Available
                      </span>
                    );

                  return (
                    <li
                      key={coder.agentId}
                      data-coder-agent-item={coder.agentId}
                      className={cn(
                        warning &&
                          "border-l-4 border-l-[hsl(var(--tone-warning))] bg-[color-mix(in_srgb,hsl(var(--tone-warning))_5%,hsl(var(--card)))]",
                      )}
                    >
                      <div
                        data-coder-row={coder.agentId}
                        data-coder-warning={warning ? coder.agentId : undefined}
                        className={cn(
                          "px-4 py-2.5 [@container_coders-table_(min-width:50rem)]:py-2",
                          CODER_GRID_CLASS,
                          warning && "pl-3",
                        )}
                      >
                        {/* Col 1: Coder + Harness (+ warning when applicable) */}
                        <div className="flex min-w-0 items-center justify-between gap-2 [@container_coders-table_(min-width:50rem)]:justify-start">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[hsl(var(--tile-chip))]">
                              <HarnessLogo id={coder.harnessId} name={coder.harnessName} className="h-4 w-4" />
                            </div>
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Link
                                  to={`/agents/${coder.agentId}`}
                                  className="inline-flex items-center truncate text-sm font-semibold text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
                                >
                                  {coder.name}
                                </Link>
                                <span className="text-xs text-muted-foreground">{coder.agentId}</span>
                                {rowChip ? (
                                  <span
                                    data-coder-warning-chip={coder.agentId}
                                    className={cn(HARNESS_PILL_BASE, availabilityToneClasses("automatic"), "text-[10px]")}
                                  >
                                    <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                                    {rowChip}
                                  </span>
                                ) : null}
                              </div>
                              <p className="truncate text-xs text-muted-foreground" title={projectNames}>
                                {coder.harnessName}
                                {projectsNote ? ` · ${projectsNote}` : ""}
                              </p>
                            </div>
                          </div>
                          <div className="shrink-0 [@container_coders-table_(min-width:50rem)]:hidden">
                            {statusReadout}
                          </div>
                        </div>

                        {/* Mobile meta line for pays-with & seat */}
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs [@container_coders-table_(min-width:50rem)]:hidden">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="text-muted-foreground">Pays:</span>
                            {coder.transportMode === "endpoint-routed" ? (
                              <>
                                <span
                                  title={paysWithTitle}
                                  className={cn(
                                    "font-medium",
                                    paysWith.unavailable ? "text-[hsl(var(--tone-warning-fg))]" : "text-foreground",
                                  )}
                                >
                                  {paysWith.name}
                                </span>
                                {!paysWith.unavailable && paysWith.from ? (
                                  <span className="text-muted-foreground">({paysWith.from})</span>
                                ) : null}
                                {settingsFaultInSome ? (
                                  <span className="font-medium text-[hsl(var(--tone-warning-fg))]">
                                    {settingsFaultInSome}
                                  </span>
                                ) : null}
                                {settingsFaultLink}
                              </>
                            ) : coder.machineSignIn?.email ? (
                              <>
                                <span className="font-medium text-foreground">{coder.machineSignIn.email}</span>
                                <span className="text-muted-foreground">
                                  ({signInProvenance})
                                </span>
                              </>
                            ) : coder.machineSignIn ? (
                              <>
                                <span className="font-medium text-foreground">Not signed in</span>
                                <span className="text-muted-foreground">({signInProvenance})</span>
                              </>
                            ) : (
                              <NotAvailableYet />
                            )}
                          </div>
                        </div>

                        {/* Mobile pickers row */}
                        <div className="mt-2 flex flex-wrap items-center gap-2 [@container_coders-table_(min-width:50rem)]:hidden">
                          <Select
                            value={coder.machine ?? OWN_COMPUTER}
                            disabled={machineBusy}
                            onValueChange={(next) => requestMoveMachine(coder, next)}
                          >
                            <SelectTrigger
                              aria-label={`Choose where ${coder.name}'s new chats start`}
                              className="h-8 w-auto min-w-[9.5rem] gap-1.5 rounded-lg text-xs [@media(pointer:coarse)]:min-h-11"
                            >
                              <MachineIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                              <SelectValue>{machineLabel}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                <SelectLabel>New chats start on</SelectLabel>
                                {machineOptions.map((opt) => (
                                  <SelectItem key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                          {coder.transportMode === "endpoint-routed" && data.poolsSupported ? (
                            <AccountPoolChooser
                              variant="dropdown"
                              label={`Change account pool for ${coder.name}`}
                              className="w-auto min-w-[13rem] max-w-full [@media(pointer:coarse)]:min-h-11"
                              pools={data.pools}
                              value={coder.agentPoolId}
                              allowInherit
                              inheritTarget={inheritTarget}
                              danglingPoolId={
                                coder.agentPoolId !== null && !data.pools.some((p) => p.id === coder.agentPoolId)
                                  ? coder.agentPoolId
                                  : null
                              }
                              disabled={poolBusy}
                              onChange={(next) => void handlePickPool(coder, next)}
                            />
                          ) : null}
                        </div>

                        {/* Col 2 (Desktop): the computer its new chats start on */}
                        <div className="hidden [@container_coders-table_(min-width:50rem)]:block">
                          <Select
                            value={coder.machine ?? OWN_COMPUTER}
                            disabled={machineBusy}
                            onValueChange={(next) => requestMoveMachine(coder, next)}
                          >
                            <SelectTrigger
                              aria-label={`Choose where ${coder.name}'s new chats start`}
                              data-coder-machine-select={coder.agentId}
                              className="h-8 w-full gap-1.5 rounded-lg px-2.5 text-xs"
                            >
                              <div className="flex min-w-0 items-center gap-1.5">
                                <MachineIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                                <span className="truncate">{machineLabel}</span>
                              </div>
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                <SelectLabel>New chats start on</SelectLabel>
                                {machineOptions.map((opt) => (
                                  <SelectItem key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        </div>

                        {/* Col 3 (Desktop): Pays with + provenance */}
                        <div
                          data-coder-pays-column
                          className="hidden min-w-0 [@container_coders-table_(min-width:50rem)]:block"
                        >
                          {coder.transportMode === "endpoint-routed" ? (
                            <div className="space-y-0.5">
                              {data.poolsSupported ? (
                                <AccountPoolChooser
                                  variant="dropdown"
                                  label={`Account pool for ${coder.name}`}
                                  triggerData={{ "data-coder-pool-select": coder.agentId }}
                                  className="h-7 w-full text-xs"
                                  pools={data.pools}
                                  value={coder.agentPoolId}
                                  allowInherit
                                  inheritTarget={inheritTarget}
                                  danglingPoolId={
                                    coder.agentPoolId !== null && !data.pools.some((p) => p.id === coder.agentPoolId)
                                      ? coder.agentPoolId
                                      : null
                                  }
                                  disabled={poolBusy}
                                  onChange={(next) => void handlePickPool(coder, next)}
                                />
                              ) : (
                                <span
                                  title={paysWithTitle ?? paysWithHeading}
                                  className={cn(
                                    "block truncate text-xs font-medium",
                                    paysWith.unavailable ? "text-[hsl(var(--tone-warning-fg))]" : "text-foreground",
                                  )}
                                >
                                  {paysWithHeading}
                                </span>
                              )}
                              <p
                                title={paysWithTitle ?? (settingsFaultLink ? undefined : paysWithNote)}
                                data-coder-pays-with={coder.agentId}
                                className={cn(
                                  "pl-0.5 text-[10px]",
                                  !settingsFaultLink && "truncate",
                                  paysWith.unavailable || settingsFaultLink
                                    ? "font-medium text-[hsl(var(--tone-warning-fg))]"
                                    : "text-muted-foreground",
                                )}
                              >
                                {settingsFaultLink ? (
                                  <>
                                    {settingsFaultInSome && data.poolsSupported ? `${paysWith.name}. ` : null}
                                    {settingsFaultInSome ?? paysWith.name} {settingsFaultLink}
                                  </>
                                ) : (
                                  paysWithNote
                                )}
                              </p>
                            </div>
                          ) : (
                            <div className="space-y-0.5">
                              {coder.machineSignIn?.email ? (
                                <span
                                  title={coder.machineSignIn.email}
                                  className="block truncate text-xs font-medium text-foreground"
                                >
                                  {coder.machineSignIn.email}
                                </span>
                              ) : coder.machineSignIn ? (
                                <span className="block truncate text-xs font-medium text-foreground">Not signed in</span>
                              ) : (
                                <NotAvailableYet className="block" />
                              )}
                              <p title={signInProvenance} className="truncate text-[10px] text-muted-foreground">
                                {signInProvenance}
                              </p>
                            </div>
                          )}
                        </div>

                        {/* Col 4 (Desktop): Running now / Available for new sessions */}
                        <div className="hidden justify-end [@container_coders-table_(min-width:50rem)]:flex">
                          {statusReadout}
                        </div>

                        <CoderStartReason start={start ?? (poolStartSaid ? undefined : poolStart)} />
                      </div>

                      {/* Nested live sessions directly under this agent */}
                      <CoderSessionsList
                        coder={coder}
                        now={data.now}
                        pools={data.pools}
                        poolsSupported={data.poolsSupported}
                        projectById={projectById}
                        projectsUnreadable={projectsUnreadable}
                        availableMachines={data.availableMachines}
                        sessionMetaByKey={sessionMetaByKey}
                        sessionMetaError={sessionMetaError}
                        providerAccounts={providerAccounts}
                      />
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}

      <AlertDialog open={pendingMove !== null} onOpenChange={(open) => !open && setPendingMove(null)}>
        <AlertDialogContent data-move-machine-dialog>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Start {pendingMove?.coder.name}&apos;s new chats on {computerInWords(pendingMove?.nextMachine ?? null)}?
            </AlertDialogTitle>
            <AlertDialogDescription className="space-y-1.5">
              <span className="block">
                {pendingMove ? chatsLeftBehindNote(pendingMove.coder.name, computerItLeaves(pendingMove.coder)) : null}
              </span>
              <span className="block">Its access ({pendingMove?.coder.mayChange}) stays the same.</span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyMachineAgent !== null}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busyMachineAgent !== null}
              onClick={() => {
                if (!pendingMove) return;
                const { coder, nextMachine } = pendingMove;
                setPendingMove(null);
                void commitMoveMachine(coder, nextMachine);
              }}
            >
              Change computer
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <CrossPayerPoolDialog
        request={pendingPool?.request ?? null}
        busy={busyPoolAgent !== null}
        onCancel={() => setPendingPool(null)}
        onConfirm={() => {
          if (!pendingPool || !data) return;
          const coder = data.coders.find((c) => c.agentId === pendingPool.agentId);
          void commitPool(
            pendingPool.agentId,
            coder?.name ?? pendingPool.agentId,
            pendingPool.poolId,
          ).finally(() => setPendingPool(null));
        }}
      />
    </div>
  );
}
