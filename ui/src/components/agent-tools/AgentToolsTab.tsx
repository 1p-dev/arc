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
import { Badge } from "@/components/ui/badge";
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
import { cn } from "@/lib/utils";
import { GatewayContext } from "@/gateway/store";
import {
  clearAgentTools,
  setAgentTools,
  useAgentTools,
  useToolCatalogue,
  type ToolInfo,
} from "@/monitors/hooks";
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
 */
export function AgentToolsTab({ agentId, agentLabel }: Props) {
  const gw = useContext(GatewayContext);
  const { state, loading, error, refetch } = useAgentTools(agentId);
  const { catalogue, loading: catLoading, error: catalogueError } = useToolCatalogue();

  // Pending drafts: we edit local state, then save.
  const [pendingGroup, setPendingGroup] = useState<string | null>(null);
  const [pendingAllow, setPendingAllow] = useState<string[] | null>(null);
  /** Legend-driven chip filter. Empty set = show all sources. Click a
   *  legend item to include only that source; click again to remove. */
  const [chipFilter, setChipFilter] = useState<Set<string>>(new Set());
  const toggleChipFilter = (source: string) => {
    setChipFilter((prev) => {
      const next = new Set(prev);
      if (next.has(source)) next.delete(source);
      else next.add(source);
      return next;
    });
  };
  const [pendingDeny, setPendingDeny] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [drawerMode, setDrawerMode] = useState<"allow" | "deny" | null>(null);
  const [confirmPolicyReplacement, setConfirmPolicyReplacement] = useState(false);
  const [staleNameOpen, setStaleNameOpen] = useState(false);

  const hasAgentPolicy = state?.policySource === "agent-config";
  const effectiveGroup = pendingGroup ?? state?.group ?? "";
  const effectiveAllow = useMemo(
    () => pendingAllow ?? (hasAgentPolicy && pendingGroup !== null ? [] : (state?.alsoAllow ?? [])),
    [hasAgentPolicy, pendingAllow, pendingGroup, state?.alsoAllow],
  );
  const effectiveDeny = useMemo(
    () => pendingDeny ?? (hasAgentPolicy && pendingGroup !== null ? [] : (state?.deny ?? [])),
    [hasAgentPolicy, pendingDeny, pendingGroup, state?.deny],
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
   * of them: thirteen a coding agent can call -- memory_search, memory_get,
   * the sessions_* family, agent_chat, subagents, cron, webhook, image --
   * appear in no template, and a `full` agent has sixteen. Reading the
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
  type ToolSource = "agent-config" | "override" | "group" | "profile" | "deny" | "discoverable";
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

  const onSave = async (replaceAgentPolicy = false) => {
    if (!dirty || !effectiveGroup) return;
    setSaving(true);
    try {
      await setAgentTools(gw, agentId, {
        group: effectiveGroup,
        alsoAllow: effectiveAllow,
        deny: effectiveDeny,
        ...(replaceAgentPolicy ? { replaceAgentPolicy: true } : {}),
      });
      setPendingGroup(null);
      setPendingAllow(null);
      setPendingDeny(null);
      await refetch();
      toast.success("Tool configuration saved");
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
  };

  const onResetToRoleDefault = async () => {
    setSaving(true);
    try {
      await clearAgentTools(gw, agentId);
      setPendingGroup(null);
      setPendingAllow(null);
      setPendingDeny(null);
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

  return (
    <div className="flex flex-col gap-5 rounded-xl bg-card p-5 shadow-surface">
      {/* Header strip: group + stats ---------------------------------- */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Select
          value={effectiveGroup}
          onValueChange={(v) => {
            if (hasAgentPolicy && pendingGroup === null) {
              setPendingAllow([]);
              setPendingDeny([]);
            }
            setPendingGroup(v);
          }}
          disabled={saving}
        >
          <SelectTrigger aria-label="Tool group" className="h-8 w-40">
            <SelectValue placeholder={hasAgentPolicy ? "Custom tools" : "Pick a group"} />
          </SelectTrigger>
          <SelectContent>
            {catalogue.groups.map((g) => (
              <SelectItem key={g.id} value={g.id}>
                <span className="flex items-center gap-2">
                  <span>{g.label}</span>
                  {g.deprecated ? (
                    <Badge variant="outline" className="text-[10px]">
                      deprecated
                    </Badge>
                  ) : null}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {profileLabel ? (
            <span>
              profile{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-[11px] text-foreground">
                {profileLabel}
              </code>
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

        {!captureDisabled && (
        <div className="ml-auto flex items-baseline gap-2 whitespace-nowrap text-xs text-muted-foreground">
          {liveCapture ? (
            <>
              <span className="text-base font-semibold text-foreground tabular-nums">
                {liveCapture.count}
              </span>
              <span>loaded · {formatAge(liveCapture.capturedAt)}</span>
            </>
          ) : (
            <span className="italic">no live capture — send a message to populate</span>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-8 w-8 px-0"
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
        )}
      </div>

      {/* Group description + notes on separate lines so the relationship
          reads as "here's what this group is" then "and here's when to
          use it". Cramming both onto one line with "Use for ..." running
          in made the role-default pill look like part of the sentence. */}
      {groupInfo ? (
        <div className="-mt-2 space-y-0.5">
          <p className="text-xs text-muted-foreground">{groupInfo.description}</p>
          {groupInfo.notes ? (
            <p className="text-xs italic text-muted-foreground/70">{groupInfo.notes}</p>
          ) : null}
        </div>
      ) : hasAgentPolicy ? (
        <div className="-mt-2 space-y-0.5">
          <p className="text-xs text-muted-foreground">
            This agent has its own restricted tool setup.
          </p>
          <p className="text-xs italic text-amber-700 dark:text-amber-300">
            Choose a named group only when you intend to replace it.
          </p>
        </div>
      ) : null}

      {/* Overrides: two rows on the card, hairlines above, between and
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

      {/* Effective unified list --------------------------------------- */}
      <section className="space-y-2">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="text-sm font-semibold">Available Tools</h3>
          <span className="text-xs text-muted-foreground">
            ({counts["agent-config"] + counts.group + counts.profile + counts.override}/
            {counts["agent-config"] +
              counts.group +
              counts.profile +
              counts.override +
              counts.discoverable}
            )
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
            <LegendItem
              source="group"
              colour="bg-background border"
              label={`group (${counts.group})`}
              active={chipFilter.has("group")}
              onClick={() => toggleChipFilter("group")}
            />
            {counts["agent-config"] > 0 ? (
              <LegendItem
                source="agent-config"
                colour="bg-amber-100 dark:bg-amber-950/40 border-amber-300"
                label={`custom (${counts["agent-config"]})`}
                active={chipFilter.has("agent-config")}
                onClick={() => toggleChipFilter("agent-config")}
              />
            ) : null}
            {counts.override > 0 ? (
              <LegendItem
                source="override"
                colour="bg-emerald-100 dark:bg-emerald-950/40 border-emerald-300"
                label={`override (${counts.override})`}
                active={chipFilter.has("override")}
                onClick={() => toggleChipFilter("override")}
              />
            ) : null}
            {counts.profile > 0 ? (
              <LegendItem
                source="profile"
                colour="bg-sky-100 dark:bg-sky-950/40 border-sky-300"
                label={`profile (${counts.profile})`}
                active={chipFilter.has("profile")}
                onClick={() => toggleChipFilter("profile")}
              />
            ) : null}
            {counts.discoverable > 0 ? (
              <LegendItem
                source="discoverable"
                colour="bg-transparent border-input"
                label={`discoverable (${counts.discoverable})`}
                active={chipFilter.has("discoverable")}
                onClick={() => toggleChipFilter("discoverable")}
              />
            ) : null}
            {counts.deny > 0 ? (
              <LegendItem
                source="deny"
                colour="bg-rose-100 dark:bg-rose-950/40 border-rose-300"
                label={`deny (${counts.deny})`}
                active={chipFilter.has("deny")}
                onClick={() => toggleChipFilter("deny")}
              />
            ) : null}
            {chipFilter.size > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setChipFilter(new Set())}
                className="h-6 px-2 text-[10px] font-normal text-muted-foreground hover:text-foreground"
              >
                clear
              </Button>
            ) : null}
          </div>
        </div>
        {/* A recessed track in the sidebar tone, the chips flat on it. */}
        <div
          data-testid="effective-tool-chips"
          className="flex flex-wrap gap-1 rounded-lg bg-sidebar p-3"
        >
          {effectiveChips.length === 0 ? (
            <span className="text-xs text-muted-foreground">No tools resolved for this agent.</span>
          ) : (
            (() => {
              const visible =
                chipFilter.size === 0
                  ? effectiveChips
                  : effectiveChips.filter((c) => chipFilter.has(c.source));
              if (visible.length === 0) {
                return (
                  <span className="text-xs text-muted-foreground">
                    No tools match the active filter.
                  </span>
                );
              }
              return visible.map((c) => (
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
              ));
            })()
          )}
        </div>
      </section>

      {/* Actions ------------------------------------------------------ */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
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
              if (hasAgentPolicy) setConfirmPolicyReplacement(true);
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
        }}
      />
      <StaleToolNameDialog
        open={staleNameOpen}
        onOpenChange={setStaleNameOpen}
        onRemoved={() => void refetch()}
      />
      <AlertDialog open={confirmPolicyReplacement} onOpenChange={setConfirmPolicyReplacement}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Replace this agent's custom tools?</AlertDialogTitle>
            <AlertDialogDescription>
              This replaces its current {state.current.profile ?? "restricted"} tool setup with the{" "}
              {groupInfo?.label ?? effectiveGroup} group. The agent may gain much broader tool
              access.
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

function LegendItem({
  source,
  colour,
  label,
  active,
  onClick,
}: {
  source: string;
  colour: string;
  label: string;
  active?: boolean;
  onClick?: () => void;
}) {
  void source;
  const Wrap: React.ElementType = onClick ? "button" : "span";
  return (
    <Wrap
      type={onClick ? "button" : undefined}
      onClick={onClick}
      aria-pressed={onClick ? Boolean(active) : undefined}
      className={cn(
        "inline-flex items-center gap-1 rounded px-1 py-0.5",
        // Opaque tones: the Hover tone on hover, the Active tone one step past it when on.
        onClick && "cursor-pointer hover:bg-accent transition-colors",
        active && "bg-sidebar-primary text-foreground font-medium hover:bg-sidebar-primary",
      )}
    >
      <span className={cn("inline-block h-2 w-3 rounded-[2px] border", colour)} />
      <span>{label}</span>
    </Wrap>
  );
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
