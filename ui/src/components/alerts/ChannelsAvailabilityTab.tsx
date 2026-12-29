import { useMemo, useState } from "react";
import {
  AlertTriangle,
  BadgeCheck,
  Check,
  ChevronDown,
  Loader2,
  Plus,
  Send,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import {
  buildChannelRowTargetPayload,
  formatAvailabilityBadge,
  isOperatorRowVerified,
  type NotificationChannelDeclaration,
  type OperatorCardChannelRow,
  type TestContactChannelResult,
} from "@/gateway/notificationsApi";
import { ChannelGlyph } from "./ChannelGlyph";

type TestFeedback = {
  state: "testing" | "ok" | "fail";
  message?: string;
};

export function ChannelsAvailabilityTab({
  contactId,
  declarations,
  operatorRows,
  onAddRow,
  onVerifyRow,
  onDeleteRow,
  onTestRow,
  onTestSelfRegistered,
}: {
  contactId: string;
  declarations: readonly NotificationChannelDeclaration[];
  operatorRows: readonly OperatorCardChannelRow[];
  onAddRow: (params: {
    contactId: string;
    channel: string;
    address: string;
    account: string | null;
    label: string | null;
    targetMetadata: Record<string, string> | null;
    verified: boolean;
  }) => Promise<boolean>;
  onVerifyRow: (rowId: string, verified: boolean) => Promise<void>;
  onDeleteRow: (rowId: string) => Promise<void>;
  onTestRow: (rowId: string) => Promise<TestContactChannelResult>;
  onTestSelfRegistered: (channelId: string) => Promise<TestContactChannelResult>;
}) {
  const [expandedChannelId, setExpandedChannelId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [addingChannelId, setAddingChannelId] = useState<string | null>(null);
  const [busyRowId, setBusyRowId] = useState<string | null>(null);
  const [testFeedback, setTestFeedback] = useState<Record<string, TestFeedback>>({});

  const rowsByChannel = useMemo(() => {
    const map = new Map<string, OperatorCardChannelRow[]>();
    for (const row of operatorRows) {
      if (row.selfRegistered) continue;
      const key = row.channel.trim().toLowerCase();
      const bucket = map.get(key) ?? [];
      bucket.push(row);
      map.set(key, bucket);
    }
    return map;
  }, [operatorRows]);

  const selfRegisteredDecls = useMemo(
    () => declarations.filter((d) => d.addressing.kind === "self-registered"),
    [declarations],
  );
  const configuredDecls = useMemo(() => {
    const known = declarations.filter(
      (d) => d.addressing.kind === "configured" && (rowsByChannel.get(d.id.toLowerCase())?.length ?? 0) > 0,
    );
    const knownIds = new Set(declarations.map((d) => d.id.toLowerCase()));
    const fallback: NotificationChannelDeclaration[] = [];
    for (const channelId of rowsByChannel.keys()) {
      if (knownIds.has(channelId)) continue;
      fallback.push({
        id: channelId,
        label: channelId,
        addressing: {
          kind: "configured",
          fields: [{ key: "address", label: "Address" }],
          multiple: true,
        },
        payload: { content: "full", markdown: false },
        answering: { modes: [] },
        canUpdate: false,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: false,
        availability: { ok: false, reason: "channel_not_registered" },
      });
    }
    return [...known, ...fallback];
  }, [declarations, rowsByChannel]);
  const unconfiguredDecls = useMemo(
    () =>
      declarations.filter(
        (d) => d.addressing.kind === "configured" && (rowsByChannel.get(d.id.toLowerCase())?.length ?? 0) === 0,
      ),
    [declarations, rowsByChannel],
  );

  const updateDraft = (channelId: string, key: string, value: string) => {
    setDrafts((prev) => ({
      ...prev,
      [channelId]: { ...prev[channelId], [key]: value },
    }));
  };

  const handleAdd = async (decl: NotificationChannelDeclaration) => {
    const values = drafts[decl.id] ?? {};
    const built = buildChannelRowTargetPayload(decl, values);
    if (!built || !contactId) return;
    setAddingChannelId(decl.id);
    try {
      const ok = await onAddRow({
        contactId,
        channel: decl.id,
        address: built.address,
        account: built.account,
        label: built.label,
        targetMetadata: built.targetMetadata,
        verified: true,
      });
      if (ok) {
        setDrafts((prev) => {
          const next = { ...prev };
          delete next[decl.id];
          return next;
        });
        setExpandedChannelId(null);
      }
    } finally {
      setAddingChannelId(null);
    }
  };

  const runRowTest = async (key: string, fn: () => Promise<TestContactChannelResult>) => {
    setTestFeedback((prev) => ({ ...prev, [key]: { state: "testing" } }));
    const result = await fn();
    if (result.ok) {
      setTestFeedback((prev) => ({ ...prev, [key]: { state: "ok", message: "Test sent" } }));
    } else {
      const reason = result.availabilityReason || result.error || "send_failed";
      setTestFeedback((prev) => ({ ...prev, [key]: { state: "fail", message: reason } }));
    }
  };

  const renderConfiguredCard = (decl: NotificationChannelDeclaration) => {
    const rows = rowsByChannel.get(decl.id.toLowerCase()) ?? [];
    const avail = formatAvailabilityBadge(decl);
    const isExpanded = expandedChannelId === decl.id;
    const fields = decl.addressing.kind === "configured" ? decl.addressing.fields : [];
    const allowMultiple = decl.addressing.kind === "configured" ? decl.addressing.multiple : true;
    const channelDraft = drafts[decl.id] ?? {};

    return (
      <div
        key={decl.id}
        data-testid={`channel-card-${decl.id}`}
        className={cn(
          "rounded-lg border border-border overflow-hidden transition-shadow",
          rows.length > 0 ? "bg-card shadow-surface" : "bg-muted/20",
        )}
      >
        <div className="flex items-center gap-3 px-4 py-3.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-muted/50 text-foreground">
            <ChannelGlyph declaration={decl} active={rows.length > 0} className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-foreground">{decl.label}</span>
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
                  avail.available
                    ? "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))]"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {avail.available ? <Check className="h-2.5 w-2.5" aria-hidden="true" /> : <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />}
                {avail.label}
              </span>
              {rows.length > 0 && (
                <span className="text-xs text-muted-foreground">
                  {rows.length} {rows.length === 1 ? "address" : "addresses"}
                </span>
              )}
            </div>
            {decl.description && (
              <p className="text-xs text-muted-foreground mt-0.5 truncate">{decl.description}</p>
            )}
          </div>
          {(rows.length === 0 || allowMultiple) && (
            <Button
              type="button"
              variant={rows.length === 0 ? "default" : "outline"}
              size="sm"
              className="h-8 px-3 text-xs shrink-0"
              onClick={() => setExpandedChannelId(isExpanded ? null : decl.id)}
            >
              <Plus className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
              {rows.length === 0 ? "Add" : "Add another"}
              <ChevronDown
                className={cn("h-3 w-3 ml-1 transition-transform", isExpanded && "rotate-180")}
                aria-hidden="true"
              />
            </Button>
          )}
        </div>

        {/* Existing operator card rows */}
        {rows.length > 0 && (
          <div className="border-t border-border/60 divide-y divide-border/50 px-4">
            {rows.map((row) => {
              const verified = isOperatorRowVerified(row);
              const fb = testFeedback[`row:${row.id}`];
              const isBusy = busyRowId === row.id;

              return (
                <div
                  key={row.id}
                  data-testid={`channel-row-${row.id}`}
                  className="py-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      {row.label && <span className="text-xs font-semibold text-foreground">{row.label}</span>}
                      <span className="font-mono text-xs text-foreground truncate">{row.address}</span>
                      {row.account && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {row.account}
                        </span>
                      )}
                      {verified ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[hsl(var(--tone-success-fg))]">
                          <BadgeCheck className="h-3.5 w-3.5" aria-hidden="true" />
                          Verified
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[hsl(var(--tone-warning-fg))]">
                          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                          Not verified
                        </span>
                      )}
                    </div>
                    {fb && fb.state !== "testing" && (
                      <p
                        className={cn(
                          "text-xs",
                          fb.state === "ok" ? "text-[hsl(var(--tone-success-fg))]" : "text-destructive",
                        )}
                      >
                        {fb.state === "ok" ? "Test sent" : `Test failed: ${fb.message}`}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 px-2.5 text-xs"
                      disabled={isBusy}
                      onClick={() => {
                        setBusyRowId(row.id);
                        void onVerifyRow(row.id, !verified).finally(() => setBusyRowId(null));
                      }}
                    >
                      {verified ? "Unverify" : "Verify"}
                    </Button>
                    {decl.testable && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        disabled={fb?.state === "testing"}
                        onClick={() => void runRowTest(`row:${row.id}`, () => onTestRow(row.id))}
                      >
                        {fb?.state === "testing" ? (
                          <Loader2 className="h-3 w-3 animate-spin mr-1" aria-hidden="true" />
                        ) : (
                          <Send className="h-3 w-3 mr-1" aria-hidden="true" />
                        )}
                        {fb?.state === "testing" ? "Testing…" : "Test"}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                      disabled={isBusy}
                      aria-label={`Remove ${row.address}`}
                      onClick={() => {
                        setBusyRowId(row.id);
                        void onDeleteRow(row.id).finally(() => setBusyRowId(null));
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Declaration-driven add-target form */}
        {isExpanded && (
          <div className="border-t border-border bg-background/60 p-4 space-y-3">
            {fields.map((field) => (
              <div key={field.key} className="grid gap-1">
                <Label htmlFor={`ch-${decl.id}-${field.key}`} className="text-xs">
                  {field.label}
                  {field.optional && <span className="ml-1 text-muted-foreground font-normal">(optional)</span>}
                </Label>
                <Input
                  id={`ch-${decl.id}-${field.key}`}
                  value={channelDraft[field.key] ?? ""}
                  onChange={(e) => updateDraft(decl.id, field.key, e.target.value)}
                  placeholder={field.placeholder ?? ""}
                  className="h-8 text-sm"
                />
              </div>
            ))}
            <div className="grid gap-1">
              <Label htmlFor={`ch-${decl.id}-label`} className="text-xs">
                Label <span className="text-muted-foreground font-normal">(optional, e.g. personal, work)</span>
              </Label>
              <Input
                id={`ch-${decl.id}-label`}
                value={channelDraft.label ?? ""}
                onChange={(e) => updateDraft(decl.id, "label", e.target.value)}
                placeholder="e.g. personal"
                className="h-8 text-sm"
              />
            </div>
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 text-xs"
                onClick={() => setExpandedChannelId(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-8 px-4 text-xs"
                disabled={addingChannelId === decl.id}
                onClick={() => void handleAdd(decl)}
              >
                {addingChannelId === decl.id ? "Saving…" : "Save"}
              </Button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Self-registered channels (In-app bell, Phone, etc.) */}
      {selfRegisteredDecls.length > 0 && (
        <section className="space-y-3">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Self-registered channels
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              These channels register automatically when a browser or Sidekick phone connects.
            </p>
          </div>
          <div className="grid gap-3">
            {selfRegisteredDecls.map((decl) => {
              const avail = formatAvailabilityBadge(decl);
              const fb = testFeedback[`self:${decl.id}`];
              return (
                <div
                  key={decl.id}
                  data-testid={`channel-card-${decl.id}`}
                  className="rounded-lg border border-border bg-card shadow-surface px-4 py-3.5 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                      <ChannelGlyph declaration={decl} active={avail.available} className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">{decl.label}</span>
                        <span
                          className={cn(
                            "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
                            avail.available
                              ? "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))]"
                              : "bg-muted text-muted-foreground",
                          )}
                        >
                          {avail.available ? <Check className="h-2.5 w-2.5" aria-hidden="true" /> : <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />}
                          {avail.label}
                        </span>
                      </div>
                      {decl.description && (
                        <p className="text-xs text-muted-foreground mt-0.5 truncate">{decl.description}</p>
                      )}
                      {fb && fb.state !== "testing" && (
                        <p
                          className={cn(
                            "text-xs mt-1",
                            fb.state === "ok" ? "text-[hsl(var(--tone-success-fg))]" : "text-destructive",
                          )}
                        >
                          {fb.state === "ok" ? "Test sent" : `Test failed: ${fb.message}`}
                        </p>
                      )}
                    </div>
                  </div>
                  {decl.testable && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 px-3 text-xs shrink-0"
                      disabled={fb?.state === "testing"}
                      onClick={() => void runRowTest(`self:${decl.id}`, () => onTestSelfRegistered(decl.id))}
                    >
                      {fb?.state === "testing" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" aria-hidden="true" />
                      ) : (
                        <Send className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
                      )}
                      {fb?.state === "testing" ? "Testing…" : "Test"}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Configured channels on operator card */}
      <section className="space-y-3">
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Configured on your card
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Addresses saved on your contact card. Verify a row so modes can deliver alerts to it, and send a test ping anytime.
          </p>
        </div>
        {configuredDecls.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border bg-card px-4 py-4 text-xs text-muted-foreground">
            No external channel addresses added yet. Add one below to receive alerts outside the browser.
          </p>
        ) : (
          <div className="grid gap-3">{configuredDecls.map(renderConfiguredCard)}</div>
        )}
      </section>

      {/* Available but unconfigured channels */}
      {unconfiguredDecls.length > 0 && (
        <section className="space-y-3">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Available channels
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Registered channels with no address on your card yet.
            </p>
          </div>
          <div className="grid gap-3">{unconfiguredDecls.map(renderConfiguredCard)}</div>
        </section>
      )}
    </div>
  );
}
