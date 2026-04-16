import { useContext, useEffect, useMemo, useState } from "react";
import { Loader2, Plus, Minus, RotateCcw, AlertTriangle, RefreshCw } from "lucide-react";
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
import { cn } from "@/lib/utils";
import { GatewayContext } from "@/gateway/store";
import {
  clearAgentTools,
  setAgentTools,
  useAgentTools,
  useToolCatalogue,
  type ToolInfo,
} from "@/monitors/hooks";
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
 * config written to openclaw.json.
 */
export function AgentToolsTab({ agentId, agentLabel }: Props) {
  const gw = useContext(GatewayContext);
  const { state, loading, error, refetch } = useAgentTools(agentId);
  const { catalogue, loading: catLoading } = useToolCatalogue();

  // Pending drafts: we edit local state, then save.
  const [pendingGroup, setPendingGroup] = useState<string | null>(null);
  const [pendingAllow, setPendingAllow] = useState<string[] | null>(null);
  const [pendingDeny, setPendingDeny] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [drawerMode, setDrawerMode] = useState<"allow" | "deny" | null>(null);

  const effectiveGroup = pendingGroup ?? state?.group ?? "";
  const effectiveAllow = pendingAllow ?? state?.alsoAllow ?? [];
  const effectiveDeny = pendingDeny ?? state?.deny ?? [];
  const dirty =
    pendingGroup !== null ||
    pendingAllow !== null ||
    pendingDeny !== null;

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

  const resolvedAllow = useMemo(() => {
    const set = new Set(groupBaselineAllow);
    for (const t of effectiveAllow) set.add(t);
    for (const t of effectiveDeny) set.delete(t);
    return Array.from(set).sort();
  }, [groupBaselineAllow, effectiveAllow, effectiveDeny]);

  const resolvedDeny = useMemo(() => {
    const set = new Set<string>(groupInfo?.template.deny ?? []);
    for (const t of effectiveDeny) set.add(t);
    // alsoAllow tools never appear in deny
    for (const t of effectiveAllow) set.delete(t);
    return Array.from(set).sort();
  }, [groupInfo, effectiveAllow, effectiveDeny]);

  // Live count from the last LLM capture. This is the ground truth for
  // "what tools did the LLM actually see" -- it includes the OpenClaw
  // profile's contribution (coding/messaging/full) which the group resolver
  // above doesn't know about. Null means no capture yet; the UI shows a
  // "send a message" hint in that case.
  const [liveCapture, setLiveCapture] = useState<{ count: number; capturedAt: number; names: string[] } | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);

  const fetchLiveCount = useMemo(() => {
    return async () => {
      if (!agentId || gw.status !== "connected") return;
      setLiveLoading(true);
      try {
        const res = await gw.request("prompt-config.system-prompt", { agentId });
        if (res.ok && res.payload) {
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

  const onSave = async () => {
    if (!dirty || !effectiveGroup) return;
    setSaving(true);
    try {
      await setAgentTools(gw, agentId, {
        group: effectiveGroup,
        alsoAllow: effectiveAllow,
        deny: effectiveDeny,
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

  if (loading || catLoading || !state || !catalogue) {
    return (
      <div className="flex items-center gap-2 px-6 py-10 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading tool configuration
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center gap-2 px-6 py-10 text-sm text-destructive">
        <AlertTriangle className="h-4 w-4" />
        {error}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6 px-6 py-6">
      {/* Group selector ----------------------------------------------- */}
      <section className="space-y-2">
        <div className="flex items-baseline justify-between">
          <h3 className="text-sm font-semibold">Group</h3>
          {!state.stored ? (
            <Badge variant="outline" className="text-[10px]">role default</Badge>
          ) : null}
        </div>
        <Select
          value={effectiveGroup}
          onValueChange={(v) => setPendingGroup(v)}
          disabled={saving}
        >
          <SelectTrigger className="max-w-sm">
            <SelectValue placeholder="Pick a group" />
          </SelectTrigger>
          <SelectContent>
            {catalogue.groups.map((g) => (
              <SelectItem key={g.id} value={g.id}>
                <span className="flex items-center gap-2">
                  <span>{g.label}</span>
                  {g.deprecated ? (
                    <Badge variant="outline" className="text-[10px]">deprecated</Badge>
                  ) : null}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {groupInfo ? (
          <p className="text-xs text-muted-foreground">{groupInfo.description}</p>
        ) : null}
        {groupInfo?.notes ? (
          <p className="text-xs italic text-muted-foreground/80">{groupInfo.notes}</p>
        ) : null}
      </section>

      {/* Also-allow chips --------------------------------------------- */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">Also allow</h3>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setDrawerMode("allow")}
            disabled={saving}
          >
            <Plus className="mr-1 h-3.5 w-3.5" />
            Add tools
          </Button>
        </div>
        {effectiveAllow.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No extra tools beyond the group baseline.
          </p>
        ) : (
          <ChipList
            names={effectiveAllow}
            toolsByName={toolsByName}
            onRemove={(name) =>
              setPendingAllow((prev) => (prev ?? effectiveAllow).filter((t) => t !== name))
            }
            accent="allow"
          />
        )}
      </section>

      {/* Deny chips --------------------------------------------------- */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">Deny</h3>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setDrawerMode("deny")}
            disabled={saving}
          >
            <Minus className="mr-1 h-3.5 w-3.5" />
            Remove tools
          </Button>
        </div>
        {effectiveDeny.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            Nothing removed from the group baseline.
          </p>
        ) : (
          <ChipList
            names={effectiveDeny}
            toolsByName={toolsByName}
            onRemove={(name) =>
              setPendingDeny((prev) => (prev ?? effectiveDeny).filter((t) => t !== name))
            }
            accent="deny"
          />
        )}
      </section>

      {/* Effective preview ------------------------------------------- */}
      <section className="space-y-2">
        <div className="flex items-baseline justify-between">
          <h3 className="text-sm font-semibold">Effective tools</h3>
          <div className="flex items-center gap-2 text-xs">
            {liveCapture ? (
              <>
                <Badge variant="secondary" className="text-[10px]">
                  {liveCapture.count} loaded live
                </Badge>
                <span className="text-muted-foreground">
                  captured {formatAge(liveCapture.capturedAt)}
                </span>
              </>
            ) : (
              <span className="text-muted-foreground italic">
                no live capture yet -- send a message to the agent to populate
              </span>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-1.5"
              onClick={() => void fetchLiveCount()}
              disabled={liveLoading}
              title="Refresh live count"
            >
              <RefreshCw className={cn("h-3 w-3", liveLoading && "animate-spin")} />
            </Button>
          </div>
        </div>
        <div className="rounded-md border bg-muted/30 p-4 text-xs">
          <div className="mb-2 flex items-center gap-3">
            <span className="font-semibold">Profile:</span>
            <code>{groupInfo?.template.profile ?? "—"}</code>
            {liveCapture && groupInfo?.template.profile ? (
              <span className="text-muted-foreground">
                (profile + plugin tools = {liveCapture.count} total)
              </span>
            ) : null}
          </div>
          <div className="mb-2">
            <span className="font-semibold">Plugin allow</span>
            <span className="ml-2 text-muted-foreground">
              ({resolvedAllow.length}{liveCapture ? `; live ${liveCapture.count}` : ""})
            </span>
            <div className="mt-1 flex flex-wrap gap-1">
              {resolvedAllow.map((t) => {
                const live = liveCapture?.names.includes(t) ?? null;
                return (
                  <code
                    key={t}
                    className={cn(
                      "rounded px-1.5 py-0.5 font-mono text-[11px]",
                      live === false
                        ? "bg-amber-100 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
                        : "bg-background",
                    )}
                    title={live === false ? "not present in last live capture" : undefined}
                  >
                    {t}
                  </code>
                );
              })}
            </div>
          </div>
          {resolvedDeny.length > 0 ? (
            <div>
              <span className="font-semibold">Deny</span>
              <span className="ml-2 text-muted-foreground">({resolvedDeny.length})</span>
              <div className="mt-1 flex flex-wrap gap-1">
                {resolvedDeny.map((t) => (
                  <code
                    key={t}
                    className="rounded bg-background px-1.5 py-0.5 font-mono text-[11px] line-through decoration-destructive/50"
                  >
                    {t}
                  </code>
                ))}
              </div>
            </div>
          ) : null}
          {liveCapture ? (
            <div className="mt-3 border-t pt-2">
              <span className="font-semibold">Live (all {liveCapture.count})</span>
              <span className="ml-2 text-muted-foreground">-- including profile contributions</span>
              <div className="mt-1 flex flex-wrap gap-1">
                {liveCapture.names.map((t) => {
                  const inGroup = groupBaselineAllow.has(t) || resolvedAllow.includes(t);
                  return (
                    <code
                      key={t}
                      className={cn(
                        "rounded px-1.5 py-0.5 font-mono text-[11px]",
                        inGroup ? "bg-background" : "bg-sky-50 text-sky-900 dark:bg-sky-950/40 dark:text-sky-200",
                      )}
                      title={inGroup ? undefined : `from profile '${groupInfo?.template.profile ?? "?"}'`}
                    >
                      {t}
                    </code>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {/* Actions ------------------------------------------------------ */}
      <div className="flex items-center justify-between gap-2 border-t pt-4">
        <Button
          variant="ghost"
          size="sm"
          onClick={onResetToRoleDefault}
          disabled={saving || !state.stored}
          title={state.stored ? "Remove operator override -- agent falls back to its role default" : "Already on the role default"}
        >
          <RotateCcw className="mr-1 h-3.5 w-3.5" />
          Revert to role default
        </Button>
        <div className="flex gap-2">
          <Button variant="ghost" size="sm" onClick={onReset} disabled={!dirty || saving}>
            Discard
          </Button>
          <Button onClick={onSave} disabled={!dirty || saving}>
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
        addedTools={new Set(effectiveAllow)}
        deniedTools={new Set(effectiveDeny)}
        scopeLabel={agentLabel ?? agentId}
        onConfirm={(next) => {
          setPendingAllow(next.alsoAllow);
          setPendingDeny(next.deny);
        }}
      />
    </div>
  );
}

function ChipList({
  names,
  toolsByName,
  onRemove,
  accent,
}: {
  names: string[];
  toolsByName: Map<string, ToolInfo>;
  onRemove: (name: string) => void;
  accent: "allow" | "deny";
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {names.map((name) => {
        const info = toolsByName.get(name);
        return (
          <span
            key={name}
            title={info?.description ?? ""}
            className={cn(
              "group inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs",
              accent === "allow" ? "border-emerald-300 bg-emerald-50 dark:bg-emerald-950/30" : "border-rose-300 bg-rose-50 dark:bg-rose-950/30",
            )}
          >
            <code className="font-mono text-[11px]">{name}</code>
            <button
              type="button"
              onClick={() => onRemove(name)}
              className="rounded-full text-muted-foreground opacity-60 hover:bg-background hover:opacity-100"
              aria-label={`Remove ${name}`}
            >
              <span className="px-1">×</span>
            </button>
          </span>
        );
      })}
    </div>
  );
}
