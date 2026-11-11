import { useState, type ReactNode } from "react";
import { Link as RouterLink } from "react-router-dom";
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import {
  Ban,
  Check,
  ChevronDown,
  ChevronRight,
  Globe,
  Infinity as InfinityIcon,
  Loader2,
  Lock,
  Plus,
  TriangleAlert,
  Unplug,
  X,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader, SubsectionHeader } from "@/components/SectionHeader";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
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
import {
  addProgram,
  clearBlockedPrograms,
  composeEdits,
  isProgramPattern,
  removeProgram,
  setAgentMode,
  setProgramBlocked,
  setSiteMode,
  type ApprovalsEdit,
  type ProgramRow,
} from "@/gateway/execPermissions";
import {
  EVERYDAY_PROGRAMS,
  NEW_INSTANCE_PERMISSION_MODE,
  PERMISSION_MODES,
  PERMISSION_MODE_DESCRIPTIONS,
  PERMISSION_MODE_LABELS,
  permissionModeLabel,
  permissionTabPath,
  type PermissionMode,
  type PermissionModeChoice,
} from "@/lib/permissionModes";
import {
  agentPermissionSurface,
  UNCLASSIFIED_AGENT_CONTROL_REASON,
} from "@/lib/agent-detail-policy";
import type { AgentExecutionKind } from "@/lib/agentExecutionKind";
import { useAgentTools } from "@/monitors/hooks";
import { cn } from "@/lib/utils";
import { PERMISSION_MODE_TONES, PermissionModeBadge, PermissionModeIcon, ProgramIcon } from "./PermissionModeBadge";
import type { AgentPermissions, ToolChanges } from "./useAgentPermissions";

type PermissionsAgent = { id: string; name?: string; sandbox?: boolean; executionKind?: AgentExecutionKind };

type Props = {
  agent: PermissionsAgent;
  /** From `useAgentPermissions`, lifted so the sub-tab pill can show the same mode. */
  permissions: AgentPermissions;
  /** The roster, to name the agents with a setting of their own. */
  agents: ReadonlyArray<{ id: string; name?: string }>;
  /** Opens Advanced > Tools on this agent's page. */
  onOpenTools: () => void;
};

/** A null mode: the instance has not been through the permission-modes migration. */
const NOT_SET = "Not set yet (behaves as before).";

/** A disabled control greys with muted text, never `opacity`, which would wash out its label (ui-surfaces). */
const MUTED_WHEN_DISABLED = "disabled:opacity-100 disabled:text-muted-foreground";

/** A row in one of the tab's popovers, drawn as the house menu rows (ui-surfaces, B58: 9px corners in a 6px-padded popup). */
const POPOVER_ROW = "flex w-full gap-2 rounded-[9px] px-2 py-1.5 text-left hover:bg-accent";

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "1 blocked program and 2 tool changes on the Tools tab". */
function describeChanges(blockedCount: number, toolChanges: ToolChanges | null): string {
  const parts: string[] = [];
  if (blockedCount > 0) parts.push(plural(blockedCount, "blocked program"));
  const toolCount = toolChanges ? toolChanges.alsoAllow.length + toolChanges.deny.length : 0;
  if (toolCount > 0) parts.push(`${plural(toolCount, "tool change")} on the Tools tab`);
  return parts.join(" and ");
}

/** The same, naming each change, for the confirmation that clears them. */
function listChanges(programs: ProgramRow[], toolChanges: ToolChanges | null): string {
  const parts: string[] = [];
  const blocked = programs.filter((row) => row.blocked).map((row) => row.name);
  if (blocked.length > 0) parts.push(`${plural(blocked.length, "blocked program")} (${blocked.join(", ")})`);
  if (toolChanges) {
    const tools = [
      ...toolChanges.alsoAllow.map((tool) => `${tool} allowed`),
      ...toolChanges.deny.map((tool) => `${tool} denied`),
    ];
    if (tools.length > 0) parts.push(`${plural(tools.length, "tool change")} on the Tools tab (${tools.join(", ")})`);
  }
  return parts.join(" and ");
}

/**
 * Advanced > Permissions on the agent page (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 5): what this agent may run on this
 * computer. One control, one sentence and one list, then the site default.
 * Only the operator changes any of it; no agent tool reaches these settings.
 */
export function AgentPermissionsTab({ agent, permissions, agents, onOpenTools }: Props) {
  const surface = agentPermissionSurface(agent);
  if (surface === "sandboxed") return <SandboxedPermissions agentId={agent.id} onOpenTools={onOpenTools} />;
  if (surface === "remote") {
    return <PlainNotice icon={Globe}>Its permissions are set on the instance it runs on.</PlainNotice>;
  }
  if (surface === "passthrough") return <PlainNotice icon={Unplug}>No tools: it only relays to its model.</PlainNotice>;
  if (surface === "unclassified") return <PlainNotice icon={Lock}>{UNCLASSIFIED_AGENT_CONTROL_REASON}</PlainNotice>;
  return <ModePermissions agent={agent} permissions={permissions} agents={agents} />;
}

/** One neutral line for an agent the modes do not govern: the shared notice surface, its icon in the icon column. */
function PlainNotice({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <Notice>
      <Icon aria-hidden="true" />
      <NoticeText>{children}</NoticeText>
    </Notice>
  );
}

function SandboxedPermissions({ agentId, onOpenTools }: { agentId: string; onOpenTools: () => void }) {
  const { state, loading } = useAgentTools(agentId);
  const resolved = state?.resolved ?? {};
  const denied = new Set(resolved.deny ?? []);
  const toolNames = (resolved.allow ?? resolved.alsoAllow ?? []).filter((tool) => !denied.has(tool));
  return (
    <section aria-labelledby="permissions-sandboxed-heading" data-testid="agent-permissions" className="space-y-4">
      <SectionHeader
        headingId="permissions-sandboxed-heading"
        title={
          <span className="flex items-center gap-2">
            <Lock aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
            Sandboxed: commands run in its jail.
          </span>
        }
        count={loading && !state ? undefined : <SectionCount value={toolNames.length} label={toolNames.length === 1 ? "tool" : "tools"} />}
        description="Permission modes do not apply to it. Its tools decide what it can do:"
      />
      {loading && !state ? (
        <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin text-muted-foreground" />
      ) : toolNames.length > 0 ? (
        <ul aria-label="Its tools" className="flex flex-wrap gap-1.5">
          {toolNames.map((tool) => (
            <li key={tool} className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
              {tool}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">No tools listed.</p>
      )}
      <Button type="button" variant="link" size="sm" className="h-auto px-0 text-xs" onClick={onOpenTools}>
        Change them on the Tools tab
        <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
      </Button>
    </section>
  );
}

function ModePermissions({ agent, permissions, agents }: Omit<Props, "onOpenTools">) {
  const name = agent.name?.trim() || agent.id;
  const { view, display, toolChanges, saving } = permissions;
  const [pendingPreset, setPendingPreset] = useState<PermissionMode | null>(null);

  const save = async (edit: ApprovalsEdit) => {
    const result = await permissions.apply(edit);
    if (!result.ok) toast.error(result.error ?? "Could not save the permission settings.");
    return result.ok;
  };

  if (!view) {
    if (permissions.error) {
      return (
        <Notice tone="danger" accent>
          <TriangleAlert aria-hidden="true" />
          <NoticeText>{permissions.error}</NoticeText>
          <NoticeEnd>
            <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => void permissions.refetch()}>
              Retry
            </Button>
          </NoticeEnd>
        </Notice>
      );
    }
    return (
      <Notice role="status">
        <Loader2 aria-hidden="true" className="animate-spin" />
        <NoticeText className="text-muted-foreground">Loading permissions...</NoticeText>
      </Notice>
    );
  }

  const isCustom = display?.mode === "custom";
  const segments: PermissionModeChoice[] = isCustom ? [...PERMISSION_MODES, "custom"] : [...PERMISSION_MODES];
  const selected: PermissionModeChoice | null = display?.mode ?? null;
  const inherited = view.source !== "agent";

  const choose = (next: PermissionModeChoice) => {
    if (next === "custom" || saving) return;
    if (permissions.changeCount > 0) {
      setPendingPreset(next);
      return;
    }
    if (view.ownMode === next) return;
    void save(setAgentMode(agent.id, next));
  };

  const confirmPreset = async () => {
    const preset = pendingPreset;
    setPendingPreset(null);
    if (!preset) return;
    const saved = await save(composeEdits(setAgentMode(agent.id, preset), clearBlockedPrograms(agent.id)));
    if (!saved) return;
    const cleared = await permissions.clearToolChanges();
    if (!cleared.ok) toast.error(cleared.error ?? "Could not clear the tool changes.");
  };

  const description = !view.mode
    ? `${NOT_SET} Choosing a mode starts it for ${name}.`
    : isCustom
      ? `${PERMISSION_MODE_DESCRIPTIONS[view.mode]} Plus ${describeChanges(view.blockedCount, toolChanges)}.`
      : PERMISSION_MODE_DESCRIPTIONS[view.mode];

  return (
    // One section on the page frame: its header, the mode, then the programs
    // and the site default as headed groups, with no card around any of it.
    <div data-testid="agent-permissions" className="space-y-10">
      <section className="space-y-4" aria-labelledby="permissions-mode-heading">
        <SectionHeader
          headingId="permissions-mode-heading"
          title={`What ${name} can run`}
          description={
            inherited ? (
              <span className="flex flex-wrap items-center gap-1">
                Uses the site default:{" "}
                {view.siteMode ? (
                  <PermissionModeBadge mode={view.siteMode} className="text-foreground" />
                ) : (
                  <span className="text-foreground">not set yet</span>
                )}
              </span>
            ) : (
              "Its own setting, not the site default."
            )
          }
          actions={
          <div className="flex items-center gap-2">
            <label htmlFor="permissions-own-setting" className="text-xs text-muted-foreground">
              Own setting
            </label>
            <Switch
              id="permissions-own-setting"
              checked={!inherited}
              disabled={saving}
              onCheckedChange={(checked) =>
                void save(setAgentMode(agent.id, checked ? (view.siteMode ?? NEW_INSTANCE_PERMISSION_MODE) : null))
              }
            />
          </div>
          }
        />

        {/* A row of large tiles (ui-surfaces; the provider strip's track, ui-shell B61): one
            recessed track in the sidebar tone holding flat tiles. The chosen tile lifts as a
            surface card and wears its mode's ring and opaque tint (PERMISSION_MODE_TONES), so
            how much the agent may do reads at a glance. Following the site default, the chosen
            tile keeps its colour and greys its label. The track's 12px corners are the 9px
            tiles' plus the 3px inset. */}
        <RadioGroupPrimitive.Root
          aria-label={`What ${name} can run`}
          value={selected ?? ""}
          disabled={saving}
          className={cn(
            "grid gap-0.5 rounded-[12px] bg-sidebar p-[3px]",
            segments.length === 4 ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3",
          )}
        >
          {segments.map((mode) => {
            const checked = selected === mode;
            return (
              <RadioGroupPrimitive.Item
                key={mode}
                value={mode}
                data-mode={mode}
                data-inherited={checked && inherited ? "true" : "false"}
                onClick={() => choose(mode)}
                className={cn(
                  "flex min-h-16 flex-col items-center justify-center gap-1 rounded-[9px] px-2 py-2.5 text-center text-xs",
                  "transition-[background-color,box-shadow] duration-150 disabled:cursor-not-allowed",
                  checked
                    ? cn(PERMISSION_MODE_TONES[mode].selected, inherited ? "font-medium text-muted-foreground" : "font-semibold text-foreground")
                    : "bg-transparent text-foreground hover:bg-accent dark:hover:bg-background",
                )}
              >
                <PermissionModeIcon mode={mode} className="h-5 w-5" />
                <span>{permissionModeLabel(mode, mode === "custom" ? view.mode : null)}</span>
              </RadioGroupPrimitive.Item>
            );
          })}
        </RadioGroupPrimitive.Root>
        <p className="text-sm text-muted-foreground">{description}</p>

        {view.mode === "most-things" ? <EverydayTools /> : null}
        <p className="text-xs text-muted-foreground">
          Commands on a paired computer (Sidekick) follow that computer&apos;s access level instead.
        </p>
      </section>

      <ProgramsSection
        programs={view.programs}
        saving={saving}
        onRemove={(row) => void save(removeProgram(agent.id, row.key))}
        onSetBlocked={(row, blocked) => void save(setProgramBlocked(agent.id, row.key, blocked))}
        onAdd={(program, blocked) => save(addProgram(agent.id, program, blocked))}
      />

      <SiteDefaultSection
        siteMode={view.siteMode}
        agentsWithOwnMode={view.agentsWithOwnMode}
        agents={agents}
        saving={saving}
        onChange={(mode) => void save(setSiteMode(mode))}
      />

      <AlertDialog open={pendingPreset !== null} onOpenChange={(open) => (open ? null : setPendingPreset(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Switch {name} to {pendingPreset ? PERMISSION_MODE_LABELS[pendingPreset] : ""}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This clears {name}&apos;s individual changes: {listChanges(view.programs, toolChanges)}. Programs answered
              Always stay allowed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmPreset()}>Switch and clear</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function EverydayTools() {
  return (
    <Collapsible>
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="group -ml-2 h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
        >
          <ChevronRight aria-hidden="true" className="transition-transform group-data-[state=open]:rotate-90" />
          {`Everyday tools (${EVERYDAY_PROGRAMS.length})`}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul aria-label="Everyday tools" className="mt-2 flex flex-wrap gap-1">
          {EVERYDAY_PROGRAMS.map((program) => (
            <li key={program} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">
              {program}
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ProgramsSection({
  programs,
  saving,
  onRemove,
  onSetBlocked,
  onAdd,
}: {
  programs: ProgramRow[];
  saving: boolean;
  onRemove: (row: ProgramRow) => void;
  onSetBlocked: (row: ProgramRow, blocked: boolean) => void;
  onAdd: (program: string, blocked: boolean) => Promise<boolean>;
}) {
  const anyBlocked = programs.some((row) => row.blocked);
  const heading = anyBlocked ? "Allowed and blocked for good" : "Allowed for good";
  return (
    <section className="space-y-3" aria-labelledby="permissions-programs-heading">
      <SubsectionHeader
        headingId="permissions-programs-heading"
        title={heading}
        note={<SectionCount value={programs.length} label={programs.length === 1 ? "program" : "programs"} />}
        description="Programs that run without asking, or never run, whichever mode is chosen."
        action={<AddProgram disabled={saving} onAdd={onAdd} />}
      />
      {programs.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nothing allowed or blocked yet. Answering Always on a card adds the program here.
        </p>
      ) : (
        // One surface, a hairline between the rows, never a box per row (ui-surfaces).
        <ul aria-label="Programs" className={SECTION_LIST_CLASS}>
          {programs.map((row) => (
            <li
              key={row.key}
              className="flex min-h-10 items-center gap-2 px-4 py-1.5 animate-in fade-in-0 duration-200 motion-reduce:animate-none"
            >
              <ProgramIcon program={row.pattern} className="text-muted-foreground" />
              <span className="shrink-0 font-mono text-sm text-foreground">{row.name}</span>
              {row.path && row.path !== row.name ? (
                <span className="hidden min-w-0 truncate font-mono text-xs text-muted-foreground sm:inline" title={row.path}>
                  {row.path}
                </span>
              ) : null}
              <span className="ml-auto" />
              <ProgramStateMenu row={row} disabled={saving} onSetBlocked={onSetBlocked} />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove ${row.name}`}
                disabled={saving}
                onClick={() => onRemove(row)}
                className={cn("h-8 w-8 text-muted-foreground hover:text-destructive", MUTED_WHEN_DISABLED)}
              >
                <X aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const PROGRAM_STATES = [
  { blocked: false, label: "Always", detail: "Runs without asking", icon: InfinityIcon },
  { blocked: true, label: "Blocked", detail: "Never runs", icon: Ban },
] as const;

function ProgramStateMenu({
  row,
  disabled,
  onSetBlocked,
}: {
  row: ProgramRow;
  disabled: boolean;
  onSetBlocked: (row: ProgramRow, blocked: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const current = PROGRAM_STATES[row.blocked ? 1 : 0];
  const CurrentIcon = current.icon;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={`${row.name}: ${current.label}`}
          className={cn("h-8 gap-1 px-2 text-xs text-foreground aria-expanded:bg-accent [&_svg]:size-3.5", MUTED_WHEN_DISABLED)}
        >
          <CurrentIcon aria-hidden="true" className="text-muted-foreground" />
          {current.label}
          <ChevronDown aria-hidden="true" className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" side="bottom" arrow collisionPadding={8} className="w-56 p-1.5">
        {PROGRAM_STATES.map((state) => {
          const Icon = state.icon;
          const active = state.blocked === row.blocked;
          // A block names one program; `*` or a glob would block nothing in particular.
          const unavailable = state.blocked && !row.blockable;
          return (
            <button
              key={state.label}
              type="button"
              disabled={unavailable}
              aria-current={active ? "true" : undefined}
              onClick={() => {
                setOpen(false);
                if (!active) onSetBlocked(row, state.blocked);
              }}
              className={cn(POPOVER_ROW, "items-center text-sm disabled:cursor-not-allowed disabled:hover:bg-transparent")}
            >
              <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className={cn("block font-medium", unavailable ? "text-muted-foreground" : "text-foreground")}>
                  {state.label}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {unavailable ? "Block programs one by one, by name" : state.detail}
                </span>
              </span>
              {active ? <Check aria-hidden="true" className="h-4 w-4 text-foreground" /> : null}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

function AddProgram({ disabled, onAdd }: { disabled: boolean; onAdd: (program: string, blocked: boolean) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const program = value.trim();

  const submit = async (blocked: boolean) => {
    if (!program) return;
    if (/\s/u.test(program)) {
      setProblem("One program name, without arguments.");
      return;
    }
    if (isProgramPattern(program)) {
      setProblem("Name one program, not a pattern.");
      return;
    }
    if (await onAdd(program, blocked)) {
      setValue("");
      setProblem(null);
      setOpen(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setProblem(null);
      }}
    >
      {/* The house dashed "+ Add" affordance (ui-design) on the shared Button. */}
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          className={cn(
            "h-8 gap-1 border border-dashed border-border px-2.5 text-xs text-muted-foreground hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground [&_svg]:size-3.5",
            MUTED_WHEN_DISABLED,
          )}
        >
          <Plus aria-hidden="true" />
          Add a program
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" side="bottom" arrow collisionPadding={8} className="w-72 space-y-2 p-3">
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(true);
          }}
        >
          <Input
            aria-label="Program name"
            placeholder="rsync"
            autoFocus
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setProblem(null);
            }}
            className="h-8 font-mono text-sm"
          />
          {problem ? <p className="text-xs text-destructive">{problem}</p> : null}
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cn("h-8 flex-1 text-xs disabled:bg-muted [&_svg]:size-3.5", MUTED_WHEN_DISABLED)}
              disabled={!program}
              onClick={() => void submit(false)}
            >
              <InfinityIcon aria-hidden="true" />
              Always
            </Button>
            <Button
              type="submit"
              variant="outline"
              size="sm"
              className={cn("h-8 flex-1 text-xs disabled:bg-muted [&_svg]:size-3.5", MUTED_WHEN_DISABLED)}
              disabled={!program}
            >
              <Ban aria-hidden="true" />
              Block
            </Button>
          </div>
          <p className="text-[10px] text-muted-foreground">
            By name, wherever it is installed. A block is kept by name and stops the program however it is run.
          </p>
        </form>
      </PopoverContent>
    </Popover>
  );
}

function SiteDefaultSection({
  siteMode,
  agentsWithOwnMode,
  agents,
  saving,
  onChange,
}: {
  siteMode: PermissionMode | null;
  agentsWithOwnMode: Array<{ agentId: string; mode: PermissionMode }>;
  agents: ReadonlyArray<{ id: string; name?: string }>;
  saving: boolean;
  onChange: (mode: PermissionMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<PermissionMode | null>(null);
  const nameOf = (agentId: string) => agents.find((entry) => entry.id === agentId)?.name?.trim() || agentId;

  return (
    <section className="space-y-3" aria-labelledby="permissions-site-heading">
      <SubsectionHeader
        headingId="permissions-site-heading"
        title="Site default"
        description="Changing the site default affects every agent without its own setting."
      />
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {siteMode ? (
          <PermissionModeBadge mode={siteMode} className="text-foreground" />
        ) : (
          <span className="text-foreground">{NOT_SET}</span>
        )}
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cn("h-8 text-xs disabled:bg-muted", MUTED_WHEN_DISABLED)}
              disabled={saving}
              aria-label="Change the site default"
            >
              Change
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" side="bottom" arrow collisionPadding={8} className="w-72 p-1.5">
            {PERMISSION_MODES.map((mode) => {
              const active = mode === siteMode;
              return (
                <button
                  key={mode}
                  type="button"
                  aria-current={active ? "true" : undefined}
                  onClick={() => {
                    setOpen(false);
                    if (!active) setPending(mode);
                  }}
                  className={cn(POPOVER_ROW, "items-start")}
                >
                  <PermissionModeIcon mode={mode} className="mt-0.5" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-foreground">{PERMISSION_MODE_LABELS[mode]}</span>
                    <span className="block text-xs text-muted-foreground">{PERMISSION_MODE_DESCRIPTIONS[mode]}</span>
                  </span>
                  {active ? <Check aria-hidden="true" className="mt-0.5 h-4 w-4 text-foreground" /> : null}
                </button>
              );
            })}
          </PopoverContent>
        </Popover>
      </div>

      {agentsWithOwnMode.length > 0 ? (
        <div className="space-y-1.5 pt-1">
          <p className="text-xs text-muted-foreground">Agents with their own setting</p>
          <ul aria-label="Agents with their own setting" className="flex flex-wrap gap-1.5">
            {agentsWithOwnMode.map(({ agentId, mode }) => (
              <li key={agentId}>
                <RouterLink
                  to={permissionTabPath(agentId)}
                  // A chip on the surface tier that rises a tier on hover, never a bordered box (ui-surfaces).
                  className="inline-flex items-center gap-1.5 rounded-md bg-card px-2 py-1 text-xs text-foreground shadow-surface transition-shadow duration-150 hover:shadow-raised"
                >
                  <PermissionModeIcon mode={mode} className="h-3.5 w-3.5" />
                  {`${nameOf(agentId)}: ${PERMISSION_MODE_LABELS[mode]}`}
                </RouterLink>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <AlertDialog open={pending !== null} onOpenChange={(next) => (next ? null : setPending(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Make {pending ? PERMISSION_MODE_LABELS[pending] : ""} the site default?</AlertDialogTitle>
            <AlertDialogDescription>
              Changing the site default affects every agent without its own setting.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {pending ? (
            <p className="flex items-center gap-2 text-sm text-foreground">
              <PermissionModeIcon mode={pending} />
              {`${PERMISSION_MODE_LABELS[pending]}: ${PERMISSION_MODE_DESCRIPTIONS[pending]}`}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (pending) onChange(pending);
                setPending(null);
              }}
            >
              Change site default
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

