import { useContext, useEffect, useMemo, useState } from "react";
import { Loader2, Plus, Minus, RotateCcw, AlertTriangle, RefreshCw, Eraser, X } from "lucide-react";
import { toast } from "sonner";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { SectionCount, SectionHeader, SubsectionHeader } from "@/components/SectionHeader";
import { SEGMENTED_ITEM_CLASS, SEGMENTED_TRACK_CLASS } from "@/components/segmented-track";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { fuzzyMatch } from "@/lib/fuzzy-match";
import { Notice, NoticeText } from "@/components/ui/notice";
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
import { carryToolLists, isChangeableAgentType } from "@/lib/agentTypeChange";
import { cn } from "@/lib/utils";
import { GatewayContext } from "@/gateway/store";
import {
  clearAgentTools,
  setAgentTools,
  useAgentTools,
  useToolCatalogue,
  type ToolInfo,
} from "@/monitors/hooks";
import { AgentTypeDialog } from "./AgentTypeDialog";
import { StaleToolNameDialog } from "./StaleToolNameDialog";
import { ToolPickerDrawer } from "./ToolPickerDrawer";

type Props = {
  agentId: string;
  agentLabel?: string;
};

function formatAge(timestamp: number): string {
  const diffMs = Date.now() - timestamp;
  if (diffMs < 60_000) return "just now";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

/**
 * Tools tab on Agent Detail.
 *
 * Operators assign the agent to a group (main/coordinator/worker/support/...)
 * and layer per-agent add/remove on top. The group template defines a
 * baseline; `alsoAllow` adds tools on top; `deny` removes tools from the
 * baseline. All three are resolved server-side into the concrete tool
 * config written to 1p.json.
 *
 * The picker also offers the coding type, which is no group: it is the
 * worker's with lists of its own, and with other skills. Moving an agent to it
 * or back changes its type, so Save asks first and sends `profile`.
 */
export function AgentToolsTab({ agentId, agentLabel }: Props) {
  const gw = useContext(GatewayContext);
  const { state, loading, error, refetch } = useAgentTools(agentId);
  const { catalogue, loading: catLoading, error: catalogueError } = useToolCatalogue();

  // Pending drafts: we edit local state, then save. `pendingGroup` is the
  // picker's value: a group's id, or the coding type's.
  const [pendingGroup, setPendingGroup] = useState<string | null>(null);
  const [pendingAllow, setPendingAllow] = useState<string[] | null>(null);
  /** The sources chosen in the segmented control. Empty = show every source;
   *  each segment adds its source to the set or takes it out. */
  const [chipFilter, setChipFilter] = useState<Set<string>>(new Set());
  const [toolQuery, setToolQuery] = useState("");
  const [pendingDeny, setPendingDeny] = useState<string[] | null>(null);
  /** Which denials are the operator's own, whatever the type denies: they outlive a change of type. */
  const [pendingOperatorDeny, setPendingOperatorDeny] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [drawerMode, setDrawerMode] = useState<"allow" | "deny" | null>(null);
  const [confirmPolicyReplacement, setConfirmPolicyReplacement] = useState(false);
  const [confirmType, setConfirmType] = useState(false);
  const [staleNameOpen, setStaleNameOpen] = useState(false);

  const hasAgentPolicy = state?.policySource === "agent-config";
  const typeOf = (id: string | null | undefined) => catalogue?.types?.find((type) => type.id === id);
  const codingType = typeOf("coding");
  const isCodingAgent = state?.agentProfile === "coding";
  /** What the picker shows for the agent as saved; empty for tools written by hand. */
  const savedChoice = codingType && isCodingAgent && state?.group ? codingType.id : (state?.group ?? "");
  const choice = pendingGroup ?? savedChoice;
  const effectiveGroup = typeOf(choice)?.group ?? choice;
  /** The type a save would move the agent to, or null for a save of its group and lists. */
  const newType =
    codingType && isChangeableAgentType(choice) && (choice === "coding") !== isCodingAgent ? choice : null;
  const effectiveAllow = useMemo(
    () => pendingAllow ?? (hasAgentPolicy && pendingGroup !== null ? [] : (state?.alsoAllow ?? [])),
    [hasAgentPolicy, pendingAllow, pendingGroup, state?.alsoAllow],
  );
  const effectiveDeny = useMemo(
    () => pendingDeny ?? (hasAgentPolicy && pendingGroup !== null ? [] : (state?.deny ?? [])),
    [hasAgentPolicy, pendingDeny, pendingGroup, state?.deny],
  );
  const operatorDeny = (pendingOperatorDeny ?? state?.operatorDeny ?? []).filter((name) =>
    effectiveDeny.includes(name),
  );
  const dirty = pendingGroup !== null || pendingAllow !== null || pendingDeny !== null;

  const toolsByName = useMemo(() => {
    const m = new Map<string, ToolInfo>();
    for (const t of catalogue?.tools ?? []) m.set(t.name, t);
    return m;
  }, [catalogue]);

  const groupInfo = useMemo(() => {
    return catalogue?.groups.find((g) => g.id === effectiveGroup) ?? null;
  }, [catalogue, effectiveGroup]);

  // Resolve the group baseline locally for preview. The server is always
  // the source of truth -- this matches the logic in agent-groups.ts so
  // the UI shows what the next save will produce.
  const groupBaselineAllow = useMemo<Set<string>>(() => {
    return new Set(groupInfo?.template.alsoAllow ?? []);
  }, [groupInfo]);

  /**
   * The Player One profile this agent runs on: the group template's, or the
   * agent's own when it carries a hand-authored policy with no group.
   */
  const effectiveProfile: string | null =
    groupInfo?.template.profile ?? (hasAgentPolicy ? (state?.current?.profile ?? null) : null);

  /**
   * The CORE tools that profile grants, straight from the gateway (#729).
   *
   * A group template names many core tools (`exec`, `read`, `write` and the
   * rest of TOOLS_CODING reach a worker through TOOLS_ANY_ACTIVE) but not all
   * of them: those a coding agent can call -- the sessions_* family,
   * agent_chat, subagents, cron, webhook, image -- appear in no template,
   * and a `full` agent has more. Reading the
   * template alone told the tab those tools did not exist, so the deny picker
   * refused to offer them and the chip preview under-reported the agent.
   *
   * An older gateway sends no `profiles` key; the tab then behaves exactly as
   * it did before, rather than failing.
   */
  const profileTools = useMemo<Set<string>>(() => {
    if (!effectiveProfile) return new Set();
    const match = catalogue?.profiles?.find((p) => p.id === effectiveProfile);
    return new Set(match?.tools ?? []);
  }, [catalogue, effectiveProfile]);

  // Live count from the last LLM capture. It is the ground truth for "what
  // tools did the LLM actually see" -- and since #729 it is no longer the ONLY
  // place the profile's contribution shows up, so the preview below is honest
  // before the agent has ever been messaged. Null means no capture yet; the UI
  // shows a "send a message" hint in that case.
  const [liveCapture, setLiveCapture] = useState<{
    count: number;
    capturedAt: number;
    names: string[];
  } | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  // `diagnostics.promptCapture` is off by default, and then the capture RPC
  // refuses. There is no live count to offer and no message the operator could
  // send to produce one, so the whole live-count row goes rather than sitting
  // there inviting them to try (operator, 2026-09-14).
  const [captureDisabled, setCaptureDisabled] = useState(false);

  const fetchLiveCount = useMemo(() => {
    return async () => {
      if (!agentId || gw.status !== "connected") return;
      setLiveLoading(true);
      try {
        const res = await gw.request("prompt-config.system-prompt", { agentId });
        if (!res.ok && (res.payload as { error?: string } | undefined)?.error === "prompt_capture_disabled") {
          setCaptureDisabled(true);
          setLiveCapture(null);
          return;
        }
        if (res.ok && res.payload) {
          setCaptureDisabled(false);
          const payload = res.payload as { tools?: Array<{ name?: string }>; capturedAt?: number };
          const tools = payload.tools ?? [];
          if (tools.length > 0 && payload.capturedAt) {
            setLiveCapture({
              count: tools.length,
              capturedAt: payload.capturedAt,
              names: tools.map((t) => t.name ?? "").filter((n) => n.length > 0),
            });
          } else {
            setLiveCapture(null);
          }
        }
      } catch {
        // Non-fatal -- just don't update.
      } finally {
        setLiveLoading(false);
      }
    };
  }, [agentId, gw]);

  useEffect(() => {
    void fetchLiveCount();
  }, [fetchLiveCount]);

  // Unified-chip classification. Must stay above early returns so the hook
  // count is stable across renders (else React throws "more hooks than
  // previous render" when the loading-branch first resolves to data).
  type EffectiveChip = { name: string; source: ToolSource; description?: string };

  const effectiveChips = useMemo<EffectiveChip[]>(() => {
    const overrideSet = new Set(effectiveAllow);
    const denySet = new Set(effectiveDeny);
    const groupSet = groupBaselineAllow;
    const liveSet = new Set(liveCapture?.names ?? []);
    const chips = new Map<string, EffectiveChip>();
    const addChip = (name: string, source: ToolSource) => {
      const prev = chips.get(name);
      const order: ToolSource[] = [
        "discoverable",
        "profile",
        "group",
        "agent-config",
        "override",
        "deny",
      ];
      if (!prev || order.indexOf(source) > order.indexOf(prev.source)) {
        const info = toolsByName.get(name);
        chips.set(name, {
          name,
          source,
          ...(info?.description !== undefined && { description: info.description }),
        });
      }
    };
    for (const n of groupSet) addChip(n, "group");
    // The profile's core grant, from the catalogue. Group and override win the
    // label where a name is in both (see `order` above); what this adds is the
    // dozen core tools no template names (#729).
    for (const n of profileTools) addChip(n, "profile");
    for (const n of overrideSet) {
      addChip(n, hasAgentPolicy && !pendingGroup ? "agent-config" : "override");
    }
    for (const n of denySet) addChip(n, "deny");
    if (liveCapture) {
      for (const n of liveCapture.names) {
        if (!groupSet.has(n) && !overrideSet.has(n)) addChip(n, "profile");
      }
      for (const [name, chip] of chips) {
        if (
          chip.source === "group" ||
          chip.source === "agent-config" ||
          chip.source === "override"
        ) {
          if (!liveSet.has(name)) chips.set(name, { ...chip, source: "discoverable" });
        }
      }
    }
    return Array.from(chips.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [
    effectiveAllow,
    effectiveDeny,
    groupBaselineAllow,
    hasAgentPolicy,
    liveCapture,
    pendingGroup,
    profileTools,
    toolsByName,
  ]);

  const counts = useMemo(() => {
    const byKind: Record<ToolSource, number> = {
      "agent-config": 0,
      override: 0,
      group: 0,
      profile: 0,
      deny: 0,
      discoverable: 0,
    };
    for (const c of effectiveChips) byKind[c.source]++;
    return byKind;
  }, [effectiveChips]);

  const agentName = agentLabel ?? agentId;
  const currentLabel = hasAgentPolicy
    ? "it is"
    : (typeOf(savedChoice)?.label ?? catalogue?.groups.find((g) => g.id === savedChoice)?.label ?? "it is");

  const onPick = (picked: string) => {
    if (hasAgentPolicy) {
      // Its hand-written policy is replaced, so nothing of it is carried over.
      const type = typeOf(picked);
      if (pendingGroup !== picked) {
        setPendingAllow(type ? [...type.alsoAllow] : []);
        setPendingDeny(type ? [...type.deny] : []);
        setPendingOperatorDeny([]);
      }
    } else if (picked === "coding" || choice === "coding") {
      const lists = carryToolLists(
        { alsoAllow: effectiveAllow, deny: effectiveDeny, operatorDeny },
        typeOf(choice),
        typeOf(picked),
      );
      setPendingAllow(lists.alsoAllow);
      setPendingDeny(lists.deny);
      setPendingOperatorDeny(lists.operatorDeny);
    }
    setPendingGroup(picked);
  };

  const onSave = async (replaceAgentPolicy = false) => {
    if (!dirty || !effectiveGroup) return;
    // A coding agent's hand-written tools are replaced through its type as well.
    const profile = newType ?? (hasAgentPolicy && choice === "coding" ? choice : null);
    const sendsOperatorDeny =
      profile !== null || (isCodingAgent && (effectiveGroup !== state?.group || pendingOperatorDeny !== null));
    setSaving(true);
    try {
      await setAgentTools(gw, agentId, {
        ...(profile ? { profile } : { group: effectiveGroup }),
        alsoAllow: effectiveAllow,
        deny: effectiveDeny,
        ...(sendsOperatorDeny ? { operatorDeny } : {}),
        ...(replaceAgentPolicy ? { replaceAgentPolicy: true } : {}),
      });
      setPendingGroup(null);
      setPendingAllow(null);
      setPendingDeny(null);
      setPendingOperatorDeny(null);
      await refetch();
      if (newType) {
        toast.success(`${agentName} is now ${typeOf(newType)?.noun ?? newType}`, {
          description: "From its next message.",
        });
      } else {
        toast.success("Tool configuration saved");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const onReset = () => {
    setPendingGroup(null);
    setPendingAllow(null);
    setPendingDeny(null);
    setPendingOperatorDeny(null);
  };

  const onResetToRoleDefault = async () => {
    setSaving(true);
    try {
      await clearAgentTools(gw, agentId);
      setPendingGroup(null);
      setPendingAllow(null);
      setPendingDeny(null);
      setPendingOperatorDeny(null);
      await refetch();
      toast.success("Reverted to role default");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Reset failed");
    } finally {
      setSaving(false);
    }
  };

  const loadError = error ?? catalogueError;

  if (loadError) {
    return (
      <Notice role="status" tone="danger" accent>
        <AlertTriangle aria-hidden="true" />
        <NoticeText>{loadError}</NoticeText>
      </Notice>
    );
  }

  if (loading || catLoading) {
    return (
      <div
        role="status"
        className="flex items-center gap-2 px-6 py-10 text-sm text-muted-foreground"
      >
        <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
        Loading tool configuration
      </div>
    );
  }

  if (!state || !catalogue) {
    return (
      <Notice role="status" tone="danger" accent>
        <AlertTriangle aria-hidden="true" />
        <NoticeText>Tool configuration is unavailable.</NoticeText>
      </Notice>
    );
  }

  const profileLabel = effectiveProfile;
  const canEditOverrides = !hasAgentPolicy || pendingGroup !== null;

  const total =
    counts["agent-config"] + counts.group + counts.profile + counts.override + counts.discoverable;
  const available = total - counts.discoverable;
  const sourceFilters = TOOL_SOURCE_FILTERS.filter((entry) => entry.always || counts[entry.source] > 0);
  const query = toolQuery.trim();
  const visibleChips = effectiveChips
    .filter((c) => chipFilter.size === 0 || chipFilter.has(c.source))
    .filter((c) => !query || fuzzyMatch(query, [c.name, c.description ?? ""]));

  // One section on the page frame: the header with the count, the group and
  // its overrides, then the tools themselves under their own heading. No card
  // holds any of it; the tools' recessed track is the one surface.
  return (
    <div data-testid="agent-tools" className="flex flex-col gap-8">
      <section aria-labelledby="agent-tools-heading" className="space-y-4">
        <SectionHeader
          headingId="agent-tools-heading"
          title="Tools"
          count={<SectionCount value={available} total={total} label="loaded" />}
          description={
            groupInfo
              ? (typeOf(choice) ?? groupInfo).description
              : hasAgentPolicy
                ? "This agent has its own restricted tool setup."
                : "The tools this agent may call: its group's, plus what is allowed below, less what is denied."
          }
          actions={
            !captureDisabled ? (
              <div className="flex items-baseline gap-2 whitespace-nowrap text-xs text-muted-foreground">
                {liveCapture ? (
                  <>
                    <span className="text-sm font-semibold text-foreground tabular-nums">
                      {liveCapture.count}
                    </span>
                    <span>in its last prompt · {formatAge(liveCapture.capturedAt)}</span>
                  </>
                ) : (
                  <span>No prompt captured yet: send it a message</span>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 w-8 self-center px-0"
                  onClick={() => void fetchLiveCount()}
                  disabled={liveLoading}
                  title="Refresh live count"
                  aria-label="Refresh live count"
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={cn("h-3.5 w-3.5", liveLoading && "animate-spin")}
                  />
                </Button>
              </div>
            ) : undefined
          }
        />

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Select value={choice} onValueChange={onPick} disabled={saving}>
            <SelectTrigger aria-label="Tool group" className="h-8 w-40">
              <SelectValue placeholder={hasAgentPolicy ? "Custom tools" : "Pick a group"} />
            </SelectTrigger>
            <SelectContent>
              {pickerRows(catalogue.groups, codingType).map((g) => (
                <SelectItem key={g.id} value={g.id} disabled={g.id === "coding" && !isCodingAgent && !!state.typeFixedBecause}>
                  {g.label}
                </SelectItem>
              ))}
              {codingType && !isCodingAgent && state.typeFixedBecause ? (
                <p className="max-w-56 px-2 pb-1.5 pl-8 pt-1 text-xs text-muted-foreground">
                  It can&apos;t be made {codingType.noun}: {state.typeFixedBecause}.
                </p>
              ) : null}
            </SelectContent>
          </Select>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {state.agentProfile ? (
              <span>
                Profile:{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-[11px] text-foreground">
                  {state.agentProfile}
                </code>
              </span>
            ) : null}
            {profileLabel ? (
              <span>
                base tools:{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-[11px] text-foreground">
                  {profileLabel}
                </code>{" "}
                set
              </span>
            ) : null}
            {hasAgentPolicy ? (
              <span className="whitespace-nowrap italic text-amber-700 dark:text-amber-300">
                custom tools
              </span>
            ) : !state.stored ? (
              <span className="whitespace-nowrap italic">role default</span>
            ) : (
              <span className="whitespace-nowrap italic text-foreground/70">operator override</span>
            )}
          </div>
        </div>

        {groupInfo?.notes ? (
          <p className="-mt-2 text-xs italic text-muted-foreground/70">{groupInfo.notes}</p>
        ) : !groupInfo && hasAgentPolicy ? (
          <p className="-mt-2 text-xs italic text-amber-700 dark:text-amber-300">
            Choose a named group only when you intend to replace it.
          </p>
        ) : null}

        {/* Overrides: two rows on the page, hairlines above, between and
            below, never a tinted box of their own ------------------------ */}
        <section className="divide-y divide-border border-y border-border">
          <div className="flex items-center gap-2 py-2.5">
            <span className="w-20 shrink-0 text-xs font-semibold text-muted-foreground">
              Also allow
            </span>
            <div className="flex flex-1 flex-wrap items-center gap-1.5">
              {effectiveAllow.length === 0 ? (
                <span className="text-xs text-muted-foreground/70">no additions</span>
              ) : (
                effectiveAllow.map((name) => (
                  <OverrideChip
                    key={name}
                    name={name}
                    info={toolsByName.get(name)}
                    accent="allow"
                    onRemove={
                      canEditOverrides
                        ? () =>
                            setPendingAllow((prev) =>
                              (prev ?? effectiveAllow).filter((t) => t !== name),
                            )
                        : undefined
                    }
                  />
                ))
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              className="h-8 shrink-0 text-xs"
              onClick={() => setDrawerMode("allow")}
              disabled={saving || !canEditOverrides}
            >
              <Plus className="mr-1 h-3.5 w-3.5" /> Add
            </Button>
          </div>
          <div className="flex items-center gap-2 py-2.5">
            <span className="w-20 shrink-0 text-xs font-semibold text-muted-foreground">Deny</span>
            <div className="flex flex-1 flex-wrap items-center gap-1.5">
              {effectiveDeny.length === 0 ? (
                <span className="text-xs text-muted-foreground/70">no removals</span>
              ) : (
                effectiveDeny.map((name) => (
                  <OverrideChip
                    key={name}
                    name={name}
                    info={toolsByName.get(name)}
                    accent="deny"
                    onRemove={
                      canEditOverrides
                        ? () =>
                            setPendingDeny((prev) =>
                              (prev ?? effectiveDeny).filter((t) => t !== name),
                            )
                        : undefined
                    }
                  />
                ))
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              className="h-8 shrink-0 text-xs"
              onClick={() => setDrawerMode("deny")}
              disabled={saving || !canEditOverrides}
            >
              <Minus className="mr-1 h-3.5 w-3.5" /> Remove
            </Button>
          </div>
        </section>
      </section>

      {/* Every tool the agent can call ------------------------------- */}
      <section aria-labelledby="agent-tools-available-heading" className="space-y-3">
        <SubsectionHeader
          headingId="agent-tools-available-heading"
          title="Available tools"
          description="Every tool the agent can call, coloured by where it comes from. Choose sources to show only those."
        />
        <div data-testid="agent-tools-toolbar" className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <ShellSearchField
            type="search"
            value={toolQuery}
            onChange={setToolQuery}
            placeholder="Search tools"
            aria-label="Search tools"
            className="w-full sm:w-72"
          />
          <ToggleGroup
            type="multiple"
            value={[...chipFilter]}
            onValueChange={(value) => setChipFilter(new Set(value))}
            aria-label="Show tools from"
            className={cn(SEGMENTED_TRACK_CLASS, "h-auto flex-wrap")}
          >
            {sourceFilters.map((entry) => (
              <ToggleGroupItem key={entry.source} value={entry.source} className={cn(SEGMENTED_ITEM_CLASS, "gap-1.5")}>
                <span aria-hidden="true" className={cn("inline-block h-2 w-3 rounded-[2px] border", entry.swatch)} />
                {entry.label}{" "}
                <span className="tabular-nums text-muted-foreground">{counts[entry.source]}</span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {chipFilter.size > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setChipFilter(new Set())}
              className="h-8 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              Clear
            </Button>
          ) : null}
          {query ? (
            <span aria-live="polite" className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
              {visibleChips.length} {visibleChips.length === 1 ? "result" : "results"}
            </span>
          ) : null}
        </div>
        {/* A recessed track in the sidebar tone, the chips flat on it. */}
        <div
          data-testid="effective-tool-chips"
          className="flex flex-wrap gap-1 rounded-lg bg-sidebar p-3"
        >
          {effectiveChips.length === 0 ? (
            <span className="text-xs text-muted-foreground">No tools resolved for this agent.</span>
          ) : visibleChips.length === 0 ? (
            <span className="text-xs text-muted-foreground">
              {query ? `No tools match "${query}".` : "No tools match the active filter."}
            </span>
          ) : (
            visibleChips.map((c) => (
              <code
                key={c.name}
                title={
                  [sourceTitle(c.source, profileLabel), c.description]
                    .filter(Boolean)
                    .join(" — ") || undefined
                }
                className={cn(
                  "rounded border px-1.5 py-0.5 font-mono text-[11px]",
                  chipClass(c.source),
                )}
              >
                {c.name}
              </code>
            ))
          )}
        </div>
      </section>

      {/* Actions ------------------------------------------------------ */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <div className="flex flex-wrap items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="h-8 text-xs"
            onClick={onResetToRoleDefault}
            disabled={saving || !state.stored}
            title={
              state.stored
                ? "Remove operator override -- agent falls back to its role default"
                : hasAgentPolicy
                  ? "This custom setup is not an operator override"
                  : "Already on the role default"
            }
          >
            <RotateCcw className="mr-1 h-3.5 w-3.5" />
            Revert to role default
          </Button>
          {/* Where the startup warning points. A name a tool rename left behind
              sits in every agent that had it, so the cleanup belongs beside the
              per-agent controls but acts on the whole instance (#658). */}
          <Button
            variant="ghost"
            size="sm"
            className="h-8 text-xs"
            onClick={() => setStaleNameOpen(true)}
            disabled={saving}
            title="Remove one tool name from every agent's tool policy"
          >
            <Eraser className="mr-1 h-3.5 w-3.5" />
            Remove a stale tool name
          </Button>
        </div>
        <div className="flex gap-2">
          <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={onReset} disabled={!dirty || saving}>
            Discard
          </Button>
          <Button
            size="sm"
            className="h-8 text-xs"
            onClick={() => {
              if (newType) setConfirmType(true);
              else if (hasAgentPolicy) setConfirmPolicyReplacement(true);
              else void onSave();
            }}
            disabled={!dirty || saving || (hasAgentPolicy && pendingGroup === null)}
          >
            {saving ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
            Save
          </Button>
        </div>
      </div>

      {/* Drawer ------------------------------------------------------ */}
      <ToolPickerDrawer
        open={drawerMode !== null}
        onOpenChange={(o) => setDrawerMode(o ? drawerMode : null)}
        mode={drawerMode ?? "allow"}
        tools={catalogue.tools}
        groupTools={groupBaselineAllow}
        profileTools={profileTools}
        profileLabel={profileLabel}
        addedTools={new Set(effectiveAllow)}
        deniedTools={new Set(effectiveDeny)}
        scopeLabel={agentLabel ?? agentId}
        onConfirm={(next) => {
          setPendingAllow(next.alsoAllow);
          setPendingDeny(next.deny);
          setPendingOperatorDeny([
            ...operatorDeny.filter((name) => next.deny.includes(name)),
            ...next.deny.filter((name) => !effectiveDeny.includes(name)),
          ]);
        }}
      />
      <StaleToolNameDialog
        open={staleNameOpen}
        onOpenChange={setStaleNameOpen}
        onRemoved={() => void refetch()}
      />
      {newType ? (
        <AgentTypeDialog
          open={confirmType}
          onOpenChange={setConfirmType}
          agentName={agentName}
          to={newType}
          currentLabel={currentLabel}
          fromOtherGroup={!hasAgentPolicy && !isChangeableAgentType(savedChoice)}
          replacesCustomTools={hasAgentPolicy}
          onConfirm={() => {
            setConfirmType(false);
            void onSave(hasAgentPolicy);
          }}
        />
      ) : null}
      <AlertDialog open={confirmPolicyReplacement} onOpenChange={setConfirmPolicyReplacement}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Replace this agent's custom tools?</AlertDialogTitle>
            <AlertDialogDescription>
              This replaces its current {state.current.profile ?? "restricted"} tool setup with the{" "}
              {(typeOf(choice) ?? groupInfo)?.label ?? effectiveGroup} group. The agent may gain much
              broader tool access.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep custom tools</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmPolicyReplacement(false);
                void onSave(true);
              }}
            >
              Replace tools
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** The picker's rows: the groups, with the coding type right after the worker's. */
function pickerRows(
  groups: ReadonlyArray<{ id: string; label: string }>,
  codingType: { id: string; label: string; group: string } | undefined,
): ReadonlyArray<{ id: string; label: string }> {
  return codingType ? groups.flatMap((g) => (g.id === codingType.group ? [g, codingType] : [g])) : groups;
}

type ToolSource = "agent-config" | "override" | "group" | "profile" | "deny" | "discoverable";

/**
 * The sources the tools can be shown by, in the segmented control's order:
 * the group always, the rest only when some tool comes from them.
 */
const TOOL_SOURCE_FILTERS: ReadonlyArray<{ source: ToolSource; label: string; swatch: string; always?: boolean }> = [
  { source: "group", label: "Group", swatch: "bg-background border", always: true },
  { source: "agent-config", label: "Custom", swatch: "bg-amber-100 dark:bg-amber-950/40 border-amber-300" },
  { source: "override", label: "Added", swatch: "bg-emerald-100 dark:bg-emerald-950/40 border-emerald-300" },
  { source: "profile", label: "Profile", swatch: "bg-sky-100 dark:bg-sky-950/40 border-sky-300" },
  { source: "discoverable", label: "On demand", swatch: "bg-transparent border-input" },
  { source: "deny", label: "Denied", swatch: "bg-rose-100 dark:bg-rose-950/40 border-rose-300" },
];

function chipClass(
  source: "agent-config" | "override" | "group" | "profile" | "deny" | "discoverable",
): string {
  switch (source) {
    case "agent-config":
      return "bg-amber-50 text-amber-900 border-amber-300 dark:bg-amber-950/40 dark:text-amber-200";
    case "override":
      return "bg-emerald-50 text-emerald-900 border-emerald-300 dark:bg-emerald-950/40 dark:text-emerald-200";
    case "profile":
      return "bg-sky-50 text-sky-900 border-sky-300 dark:bg-sky-950/40 dark:text-sky-200";
    case "discoverable":
      // Quieter than a loaded tool by its muted words and bare fill, never by opacity.
      return "bg-transparent text-muted-foreground border-input";
    case "deny":
      return "bg-rose-50 text-rose-900 border-rose-300 line-through decoration-rose-700/60 dark:bg-rose-950/40 dark:text-rose-200";
    default:
      return "bg-background text-foreground border-border";
  }
}

function sourceTitle(
  source: "agent-config" | "override" | "group" | "profile" | "deny" | "discoverable",
  profileLabel: string | null,
): string {
  switch (source) {
    case "agent-config":
      return "from the agent's custom setup";
    case "override":
      return "operator added via 'Also allow'";
    case "profile":
      return `provided by profile '${profileLabel ?? "?"}'`;
    case "discoverable":
      return "available to load on demand via tools_load";
    case "deny":
      return "removed via 'Deny'";
    default:
      return "from the group baseline";
  }
}

function OverrideChip({
  name,
  info,
  accent,
  onRemove,
}: {
  name: string;
  info?: ToolInfo;
  accent: "allow" | "deny";
  onRemove?: () => void;
}) {
  return (
    <span
      title={info?.description ?? ""}
      className={cn(
        "group inline-flex items-center gap-0.5 rounded-full border px-2 py-0.5 text-[11px]",
        accent === "allow"
          ? "border-emerald-300 bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200"
          : "border-rose-300 bg-rose-50 text-rose-900 dark:bg-rose-950/40 dark:text-rose-200",
      )}
    >
      <code className="font-mono">{name}</code>
      {onRemove ? (
        <Button
          variant="ghost"
          size="icon"
          onClick={onRemove}
          className="ml-0.5 h-4 w-4 text-muted-foreground hover:bg-background hover:text-foreground [&_svg]:size-3"
          aria-label={`Remove ${name}`}
        >
          <X aria-hidden="true" />
        </Button>
      ) : null}
    </span>
  );
}
