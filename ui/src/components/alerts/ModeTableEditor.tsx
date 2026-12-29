import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  Loader2,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { cn } from "@/lib/utils";
import {
  DEFAULT_STEP_WAIT_MS,
  NOTIFICATION_LEVEL_ORDER,
  NOTIFICATION_STRATEGY_ORDER,
  evaluateUrgentGoesNowhere,
  formatAvailabilityBadge,
  formatStrategyLabel,
  type ActiveContactMode,
  type ContactNotificationMode,
  type ModeLevelRule,
  type ModeRoutingTable,
  type ModeWarning,
  type NotificationChannelDeclaration,
  type NotificationLevel,
  type NotificationStrategy,
  type OperatorCardChannelRow,
} from "@/gateway/notificationsApi";
import { ChannelGlyph } from "./ChannelGlyph";

const LEVEL_META: Record<NotificationLevel, { label: string; blurb: string }> = {
  urgent: { label: "Urgent", blurb: "Reach me now, whatever I am doing." },
  normal: { label: "Normal", blurb: "Most questions, approvals, and unread replies." },
  low: { label: "Low", blurb: "For the record; see it when I look." },
};

type ModeDraft = {
  name: string;
  routing: ModeRoutingTable;
  instructions: string;
};

function cloneRouting(routing: ModeRoutingTable): ModeRoutingTable {
  return {
    urgent: { ...routing.urgent, channels: [...routing.urgent.channels] },
    normal: { ...routing.normal, channels: [...routing.normal.channels] },
    low: { ...routing.low, channels: [...routing.low.channels] },
  };
}

function routingEqual(a: ModeRoutingTable, b: ModeRoutingTable): boolean {
  return NOTIFICATION_LEVEL_ORDER.every((level) => {
    const ra = a[level];
    const rb = b[level];
    return (
      ra.strategy === rb.strategy &&
      (ra.stepWaitMs ?? DEFAULT_STEP_WAIT_MS) === (rb.stepWaitMs ?? DEFAULT_STEP_WAIT_MS) &&
      ra.channels.length === rb.channels.length &&
      ra.channels.every((ch, i) => ch === rb.channels[i])
    );
  });
}

export function ModeTableEditor({
  mode,
  active,
  declarations,
  operatorRows,
  serverWarnings,
  busy,
  onSave,
  onSwitchToMode,
  onDuplicate,
  onDelete,
  onOpenChannelsTab,
}: {
  mode: ContactNotificationMode;
  active: ActiveContactMode | null;
  declarations: readonly NotificationChannelDeclaration[];
  operatorRows: readonly OperatorCardChannelRow[];
  serverWarnings: readonly ModeWarning[];
  busy: boolean;
  onSave: (patch: { name?: string; routing: ModeRoutingTable; instructions: string }) => Promise<boolean>;
  onSwitchToMode: (modeId: string) => Promise<void>;
  onDuplicate: (mode: ContactNotificationMode) => Promise<void>;
  onDelete: (modeId: string) => Promise<void>;
  onOpenChannelsTab: () => void;
}) {
  const [seededId, setSeededId] = useState(mode.id);
  const [seededUpdatedAt, setSeededUpdatedAt] = useState(mode.updatedAt);
  const [draft, setDraft] = useState<ModeDraft>(() => ({
    name: mode.name,
    routing: cloneRouting(mode.routing),
    instructions: mode.instructions,
  }));
  const [saving, setSaving] = useState(false);

  // Sync draft at render time when switching selected mode or after a clean save (ui/AGENTS.md).
  if (seededId !== mode.id || seededUpdatedAt !== mode.updatedAt) {
    setSeededId(mode.id);
    setSeededUpdatedAt(mode.updatedAt);
    setDraft({
      name: mode.name,
      routing: cloneRouting(mode.routing),
      instructions: mode.instructions,
    });
  }

  const isDirty =
    draft.name.trim() !== mode.name ||
    draft.instructions !== mode.instructions ||
    !routingEqual(draft.routing, mode.routing);

  const isActive = active?.modeId === mode.id;
  const canDelete = !mode.builtIn && !isActive;

  // Build candidate channel list strictly from `notifications.channels.list` + operator card rows.
  const declById = useMemo(
    () => new Map(declarations.map((d) => [d.id.trim().toLowerCase(), d])),
    [declarations],
  );
  const rowById = useMemo(
    () => new Map(operatorRows.map((r) => [r.id, r])),
    [operatorRows],
  );
  const configuredChannelIds = useMemo(() => {
    const set = new Set<string>();
    for (const row of operatorRows) {
      set.add(row.channel.trim().toLowerCase());
    }
    return set;
  }, [operatorRows]);

  const availableChannelIds = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const decl of declarations) {
      const id = decl.id.trim().toLowerCase();
      if (!seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    for (const row of operatorRows) {
      const id = row.channel.trim().toLowerCase();
      if (id && !seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    return ordered;
  }, [declarations, operatorRows]);

  const localUrgentWarning = useMemo(
    () => evaluateUrgentGoesNowhere(draft.routing, declarations, operatorRows),
    [draft.routing, declarations, operatorRows],
  );
  const effectiveUrgentWarning =
    localUrgentWarning ?? serverWarnings.find((w) => w.code === "urgent_goes_nowhere") ?? null;

  const updateLevelRule = (level: NotificationLevel, updater: (rule: ModeLevelRule) => ModeLevelRule) => {
    setDraft((prev) => ({
      ...prev,
      routing: {
        ...prev.routing,
        [level]: updater(prev.routing[level]),
      },
    }));
  };

  const toggleChannelRef = (level: NotificationLevel, ref: string) => {
    updateLevelRule(level, (rule) => {
      const exists = rule.channels.includes(ref);
      const nextChannels = exists
        ? rule.channels.filter((c) => c !== ref)
        : [...rule.channels, ref];
      return { ...rule, channels: nextChannels };
    });
  };

  const moveChannelRef = (level: NotificationLevel, index: number, delta: -1 | 1) => {
    updateLevelRule(level, (rule) => {
      const nextIndex = index + delta;
      if (nextIndex < 0 || nextIndex >= rule.channels.length) return rule;
      const next = [...rule.channels];
      const [item] = next.splice(index, 1);
      next.splice(nextIndex, 0, item);
      return { ...rule, channels: next };
    });
  };

  const setStrategy = (level: NotificationLevel, strategy: NotificationStrategy) => {
    updateLevelRule(level, (rule) => ({
      ...rule,
      strategy,
      ...(strategy === "one-after-another"
        ? { stepWaitMs: rule.stepWaitMs ?? DEFAULT_STEP_WAIT_MS }
        : { stepWaitMs: undefined }),
    }));
  };

  const setWaitMinutes = (level: NotificationLevel, minutes: number) => {
    const clamped = Math.max(1, Math.min(24 * 60, Math.round(minutes)));
    updateLevelRule(level, (rule) => ({
      ...rule,
      stepWaitMs: clamped * 60_000,
    }));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave({
        ...(!mode.builtIn && draft.name.trim() !== mode.name ? { name: draft.name.trim() } : {}),
        routing: draft.routing,
        instructions: draft.instructions,
      });
    } finally {
      setSaving(false);
    }
  };

  const describeRef = (ref: string): {
    label: string;
    declaration?: NotificationChannelDeclaration;
    unavailableLabel?: string;
    unconfigured?: boolean;
  } => {
    if (ref === "*") {
      return { label: "All channels" };
    }
    if (ref.startsWith("row:")) {
      const rowId = ref.slice(4);
      const row = rowById.get(rowId);
      const decl = row ? declById.get(row.channel.trim().toLowerCase()) : undefined;
      const avail = decl ? formatAvailabilityBadge(decl) : null;
      return {
        label: row ? `${decl?.label ?? row.channel} (${row.label || row.address})` : ref,
        declaration: decl,
        unavailableLabel: avail && !avail.available ? avail.label : undefined,
      };
    }
    const id = ref.trim().toLowerCase();
    const decl = declById.get(id);
    const avail = decl ? formatAvailabilityBadge(decl) : null;
    const unconfigured = decl?.addressing.kind === "configured" && !configuredChannelIds.has(id);
    return {
      label: decl?.label ?? id,
      declaration: decl,
      unavailableLabel: avail && !avail.available ? avail.label : undefined,
      unconfigured,
    };
  };

  return (
    <div className="rounded-lg border border-border bg-card shadow-surface p-4 sm:p-5 space-y-5">
      {/* Mode header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {mode.builtIn ? (
            <h2 className="text-base font-semibold text-foreground">{mode.name}</h2>
          ) : (
            <Input
              aria-label="Mode name"
              value={draft.name}
              onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
              className="h-8 w-48 text-sm font-semibold"
            />
          )}
          {isActive && (
            <span className="rounded-full bg-[hsl(var(--status-done)/0.12)] px-2.5 py-0.5 text-xs font-semibold text-[hsl(var(--tone-success-fg))]">
              Active
            </span>
          )}
          {mode.builtIn && (
            <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
              Built-in
            </span>
          )}
          {isDirty && (
            <span className="rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
              Unsaved changes
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {!isActive && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-8 px-3 text-xs"
              disabled={busy}
              onClick={() => void onSwitchToMode(mode.id)}
            >
              Use this mode
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 px-2.5 text-xs"
            disabled={busy}
            onClick={() => void onDuplicate(mode)}
          >
            <Copy className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
            Duplicate
          </Button>
          {canDelete && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={busy}
              onClick={() => void onDelete(mode.id)}
            >
              <Trash2 className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
              Delete
            </Button>
          )}
        </div>
      </div>

      {/* Non-blocking A8 warning when Urgent reaches zero available channels */}
      {effectiveUrgentWarning && (
        <Notice tone="warning" accent data-testid="urgent-goes-nowhere-warning">
          <NoticeTitle>Urgent alerts have nowhere reachable to go</NoticeTitle>
          <NoticeText>
            {effectiveUrgentWarning.message} You can still save this mode, or toggle an available channel on the Urgent row.
          </NoticeText>
        </Notice>
      )}

      {/* 3-row routing table */}
      <div className="divide-y divide-[hsl(var(--divider))] border-b border-[hsl(var(--divider))]">
        {NOTIFICATION_LEVEL_ORDER.map((level) => {
          const meta = LEVEL_META[level];
          const rule = draft.routing[level];
          const activeSet = new Set(rule.channels);
          const waitMins = Math.round((rule.stepWaitMs ?? DEFAULT_STEP_WAIT_MS) / 60_000);
          // Show channels not currently active in this level as addable chips.
          const unselectedIds = availableChannelIds.filter((id) => !activeSet.has(id));

          return (
            <div
              key={level}
              data-testid={`mode-level-${level}`}
              className="py-4 space-y-3 first:pt-0"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="text-sm font-semibold text-foreground">{meta.label}</div>
                  <div className="text-xs text-muted-foreground">{meta.blurb}</div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="sr-only" htmlFor={`strategy-${mode.id}-${level}`}>
                    Strategy for {meta.label}
                  </label>
                  <select
                    id={`strategy-${mode.id}-${level}`}
                    aria-label={`Strategy for ${meta.label}`}
                    value={rule.strategy}
                    onChange={(e) => setStrategy(level, e.target.value as NotificationStrategy)}
                    className="h-8 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  >
                    {NOTIFICATION_STRATEGY_ORDER.map((strategy) => (
                      <option key={strategy} value={strategy}>
                        {formatStrategyLabel(strategy)}
                      </option>
                    ))}
                  </select>
                  {rule.strategy === "one-after-another" && (
                    <div className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Input
                        type="number"
                        min={1}
                        max={1440}
                        aria-label={`Wait minutes between steps for ${meta.label}`}
                        value={waitMins}
                        onChange={(e) => setWaitMinutes(level, Number(e.target.value) || 10)}
                        className="h-8 w-16 px-2 text-xs text-center tabular-nums"
                      />
                      <span>min wait</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Active ordered channel chips */}
              <div className="space-y-2">
                {rule.channels.length === 0 ? (
                  <p className="text-xs italic text-muted-foreground">
                    Inbox only (no alert sent). Pick channels below to route {meta.label.toLowerCase()} alerts.
                  </p>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5" aria-label={`Selected channels for ${meta.label}`}>
                    {rule.channels.map((ref, idx) => {
                      const info = describeRef(ref);
                      return (
                        <div
                          key={ref}
                          className={cn(
                            "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium",
                            info.unavailableLabel || info.unconfigured
                              ? "border-border bg-muted/50 text-muted-foreground"
                              : "border-primary/30 bg-primary/10 text-foreground",
                          )}
                        >
                          {rule.channels.length > 1 && idx > 0 && (
                            <button
                              type="button"
                              onClick={() => moveChannelRef(level, idx, -1)}
                              aria-label="Move earlier"
                              title={`Move ${info.label} earlier`}
                              className="rounded-full p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
                            >
                              <ArrowLeft className="h-3 w-3" aria-hidden="true" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => toggleChannelRef(level, ref)}
                            className="inline-flex items-center gap-1.5 cursor-pointer"
                            title={`Remove ${info.label} from ${meta.label}`}
                          >
                            <Check className="h-3 w-3 text-primary shrink-0" aria-hidden="true" />
                            <ChannelGlyph declaration={info.declaration} channelId={ref} className="h-3.5 w-3.5 shrink-0" />
                            <span>{info.label}</span>
                            {info.unavailableLabel && (
                              <span className="inline-flex items-center gap-0.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
                                {info.unavailableLabel}
                              </span>
                            )}
                            {!info.unavailableLabel && info.unconfigured && (
                              <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                No address
                              </span>
                            )}
                          </button>
                          {rule.channels.length > 1 && idx < rule.channels.length - 1 && (
                            <button
                              type="button"
                              onClick={() => moveChannelRef(level, idx, 1)}
                              aria-label="Move later"
                              title={`Move ${info.label} later`}
                              className="rounded-full p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
                            >
                              <ArrowRight className="h-3 w-3" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Addable channels strictly from declarations + card rows */}
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {!activeSet.has("*") && (
                    <button
                      type="button"
                      onClick={() => toggleChannelRef(level, "*")}
                      className="inline-flex items-center gap-1 rounded-full border border-dashed border-border bg-background px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                      title="Include all verified channels on your card"
                    >
                      <Plus className="h-3 w-3" aria-hidden="true" />
                      All channels
                    </button>
                  )}
                  {unselectedIds.map((id) => {
                    const info = describeRef(id);
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => toggleChannelRef(level, id)}
                        className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                        title={`Add ${info.label} to ${meta.label}`}
                      >
                        <Plus className="h-3 w-3" aria-hidden="true" />
                        <ChannelGlyph declaration={info.declaration} channelId={id} active={false} className="h-3.5 w-3.5 shrink-0" />
                        <span>{info.label}</span>
                        {info.unavailableLabel && (
                          <span className="text-[10px] text-muted-foreground/80">
                            · {info.unavailableLabel}
                          </span>
                        )}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={onOpenChannelsTab}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs text-muted-foreground hover:text-foreground underline-offset-4 hover:underline"
                  >
                    Manage channels
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Instructions for agents */}
      <div className="space-y-1.5">
        <Label htmlFor={`mode-instructions-${mode.id}`} className="text-sm font-medium">
          Instructions for agents
        </Label>
        <p className="text-xs text-muted-foreground">
          Guides agent behaviour; routing always follows the table above
        </p>
        <Textarea
          id={`mode-instructions-${mode.id}`}
          rows={3}
          value={draft.instructions}
          onChange={(e) => setDraft((prev) => ({ ...prev, instructions: e.target.value }))}
          placeholder="Optional note for agents while this mode is active (e.g. batch non-urgent updates until morning)…"
          className="text-sm"
        />
      </div>

      {/* Footer actions */}
      <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-border">
        {isDirty && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 px-3 text-xs"
            disabled={saving || busy}
            onClick={() =>
              setDraft({
                name: mode.name,
                routing: cloneRouting(mode.routing),
                instructions: mode.instructions,
              })
            }
          >
            <RotateCcw className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
            Reset
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          className="h-8 px-4 text-xs"
          disabled={!isDirty || saving || busy || (!mode.builtIn && !draft.name.trim())}
          onClick={() => void handleSave()}
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" aria-hidden="true" /> : null}
          {saving ? "Saving…" : "Save changes"}
        </Button>
      </div>
    </div>
  );
}
