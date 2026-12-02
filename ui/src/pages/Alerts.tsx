import { useCallback, useEffect, useMemo, useState } from "react";
import { Link as RouterLink } from "react-router-dom";
import { Bell, History, Inbox, Plus, Send } from "lucide-react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Notice, NoticeText, NoticeTitle, noticeClassName } from "@/components/ui/notice";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useTabRoute } from "@/lib/tab-routes";
import { useGateway } from "@/gateway/hooks";
import { useOperatorRequests, type OperatorRequest } from "@/gateway/jobsApi";
import { onContactsChanged } from "@/gateway/contactsApi";
import {
  createContactMode,
  deleteContactMode,
  endContactMode,
  isOperatorRowVerified,
  switchContactMode,
  testContactChannel,
  updateContactMode,
  useActiveContactMode,
  useNotificationChannelDeclarations,
  type ContactNotificationMode,
  type ModeRoutingTable,
  type ModeWarning,
  type OperatorCardChannelRow,
} from "@/gateway/notificationsApi";
import { ActiveModeBanner } from "@/components/alerts/ActiveModeBanner";
import { ModeTableEditor } from "@/components/alerts/ModeTableEditor";
import { ChannelsAvailabilityTab } from "@/components/alerts/ChannelsAvailabilityTab";
import { isUrgentNotificationLevel } from "@/lib/notification-level";
import { QuestionContext, QuestionTitle } from "@/components/operator/QuestionText";
import { questionPlain } from "@/lib/question-text";
import { operatorAnswerSource } from "@/lib/operator-answer";
import { cn } from "@/lib/utils";

const ALERTS_ASSIST_DEF = defineAssist({
  id: "manage-alerts",
  title: "Alerts",
  coverage: {
    level: "info",
    notes:
      "Alert modes govern how Urgent, Normal, and Low items reach the operator across all declared channels.",
  },
  summary:
    "The Alerts page: named notification modes, live channel availability and per-row testing, plus waiting questions and recent history.",
  context:
    "This page manages the operator's notification modes (Current, Work, Home, Travelling, Sleep, and custom modes) and their contact card's alert channels. " +
    "The `communication` skill covers switching or editing modes with `notification_modes`, asking questions with `operator_ask` / `questions`, and sending notices with `operator_notify`. " +
    "In the history, `Via` is where each answer came from; an answer a connected coding tool gave on the operator's behalf reads `MCP · <its name>`.",
  panel: {
    autoOpen: true,
    title: "Alerts",
    placeholder: "Ask about alert modes…",
  },
});

type AlertsTab = "modes" | "channels" | "history";
const ALERTS_TABS: readonly AlertsTab[] = ["modes", "channels", "history"];

const ALERT_TABS = [
  { key: "modes" as const, label: "Modes & routing", short: "Modes" },
  { key: "channels" as const, label: "Channels & availability", short: "Channels" },
  { key: "history" as const, label: "Recent messages", short: "History" },
];

const ALERT_TAB_HEADERS: Record<AlertsTab, { title: string; description: string; prompt: string }> = {
  modes: {
    title: "Modes & routing",
    description:
      "Named modes control where Urgent, Normal, and Low alerts go and in what order. The inbox always records every item.",
    prompt:
      "Explain alert modes: how Urgent, Normal, and Low route through my active mode, and how to switch or edit a mode.",
  },
  channels: {
    title: "Channels & availability",
    description:
      "Live readiness for self-registered and configured channels on your contact card. Verify an address so modes can deliver there, and test any row directly.",
    prompt:
      "Explain alert channels: how self-registered channels work, how to add and verify an address on my card, and how to test delivery.",
  },
  history: {
    title: "Recent messages",
    description:
      "What has been sent to you recently, and how you answered. Replies on any channel come straight back to the agent that asked.",
    prompt:
      "Explain this alert history: what is recorded here, and what happens to an ask I never replied to.",
  },
};

type OperatorCardSnapshot = {
  id: string;
  channels: OperatorCardChannelRow[];
};

const DEFAULT_NEW_MODE_ROUTING: ModeRoutingTable = {
  urgent: { channels: ["in-app"], strategy: "all-at-once" },
  normal: { channels: ["in-app"], strategy: "best-one" },
  low: { channels: [], strategy: "all-at-once" },
};

export default function Alerts() {
  useAssistDefinition(ALERTS_ASSIST_DEF, "page");
  const gw = useGateway();

  const { tab: activeTab, setTab: setActiveTab } = useTabRoute<AlertsTab>({
    basePath: "/admin/alerts",
    tabs: ALERTS_TABS,
    defaultTab: "modes",
  });

  const {
    declarations,
    byId: declById,
    loading: declsLoading,
    error: declsError,
    refresh: refreshDeclarations,
  } = useNotificationChannelDeclarations(gw);

  const {
    active: activeMode,
    modes,
    resolvedContactId,
    loading: modesLoading,
    error: modesError,
    refresh: refreshModes,
  } = useActiveContactMode(gw);

  const [operatorCard, setOperatorCard] = useState<OperatorCardSnapshot | null>(null);
  const [cardLoading, setCardLoading] = useState(true);
  const [selectedModeId, setSelectedModeId] = useState<string>("");
  const [creatingMode, setCreatingMode] = useState(false);
  const [newModeName, setNewModeName] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [serverWarnings, setServerWarnings] = useState<readonly ModeWarning[]>([]);

  const {
    requests: pendingRequests,
    respond: respondToRequest,
    cancel: cancelRequest,
  } = useOperatorRequests({ status: "pending", limit: 50 });
  const [history, setHistory] = useState<OperatorRequest[]>([]);

  const refreshOperatorCard = useCallback(async () => {
    if (typeof gw?.request !== "function") {
      setCardLoading(false);
      return;
    }
    try {
      const res = await gw.request("contacts.operator.get");
      if (res.ok && res.payload) {
        const payload = res.payload as {
          contact?: { id?: string; channels?: OperatorCardChannelRow[] };
          cardChannels?: OperatorCardChannelRow[];
        };
        const contactId = payload.contact?.id ?? "";
        const persisted = Array.isArray(payload.contact?.channels) ? payload.contact.channels : [];
        const cardRows = Array.isArray(payload.cardChannels) && payload.cardChannels.length > 0
          ? payload.cardChannels
          : persisted;
        setOperatorCard({ id: contactId, channels: cardRows });
      }
    } catch {
      // Keep previous snapshot on transient read failure.
    } finally {
      setCardLoading(false);
    }
  }, [gw]);

  const refreshHistory = useCallback(async () => {
    if (typeof gw?.request !== "function") return;
    try {
      const res = await gw.request("operator.listRequests", { limit: 50 });
      if (res.ok && res.payload) {
        setHistory(
          ((res.payload as { requests?: OperatorRequest[] }).requests ?? []).filter((r) => r.status !== "pending"),
        );
      }
    } catch {
      // Non-fatal for Modes/Channels tabs.
    }
  }, [gw]);

  useEffect(() => {
    void refreshOperatorCard();
    void refreshHistory();
  }, [refreshOperatorCard, refreshHistory]);

  useEffect(() => {
    if (typeof gw?.on !== "function") return;
    return onContactsChanged(gw, () => {
      void refreshOperatorCard();
      void refreshDeclarations();
    });
  }, [gw, refreshOperatorCard, refreshDeclarations]);

  // Select active mode (or first mode) once modes load.
  useEffect(() => {
    if (modes.length === 0) return;
    if (selectedModeId && modes.some((m) => m.id === selectedModeId)) return;
    const preferred = activeMode?.modeId && modes.some((m) => m.id === activeMode.modeId)
      ? activeMode.modeId
      : modes[0].id;
    setSelectedModeId(preferred);
  }, [activeMode?.modeId, modes, selectedModeId]);

  const contactId = operatorCard?.id || resolvedContactId || "";
  const operatorRows = useMemo(() => operatorCard?.channels ?? [], [operatorCard]);

  const unverifiedRows = useMemo(
    () => operatorRows.filter((row) => !row.selfRegistered && !isOperatorRowVerified(row)),
    [operatorRows],
  );

  const selectedMode = useMemo(
    () => modes.find((m) => m.id === selectedModeId) ?? modes[0] ?? null,
    [modes, selectedModeId],
  );

  const handleSwitchMode = useCallback(
    async (modeId: string, endsAt?: string) => {
      setActionBusy(true);
      setActionError(null);
      try {
        const res = await switchContactMode(gw, {
          ...(contactId ? { contactId } : {}),
          modeId,
          ...(endsAt ? { endsAt } : {}),
        });
        setServerWarnings(res.warnings);
        await refreshModes();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Couldn't switch mode.");
      } finally {
        setActionBusy(false);
      }
    },
    [contactId, gw, refreshModes],
  );

  const handleEndEarly = useCallback(async () => {
    setActionBusy(true);
    setActionError(null);
    try {
      await endContactMode(gw, contactId || undefined);
      setServerWarnings([]);
      await refreshModes();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Couldn't end mode early.");
    } finally {
      setActionBusy(false);
    }
  }, [contactId, gw, refreshModes]);

  const handleSaveMode = useCallback(
    async (patch: { name?: string; routing: ModeRoutingTable; instructions: string }): Promise<boolean> => {
      if (!selectedMode) return false;
      setActionError(null);
      try {
        const res = await updateContactMode(gw, {
          ...(contactId ? { contactId } : {}),
          modeId: selectedMode.id,
          ...(patch.name ? { name: patch.name } : {}),
          routing: patch.routing,
          instructions: patch.instructions,
        });
        setServerWarnings(res.warnings);
        await refreshModes();
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Couldn't save mode.");
        return false;
      }
    },
    [contactId, gw, refreshModes, selectedMode],
  );

  const handleCreateMode = useCallback(
    async (name: string, routing: ModeRoutingTable = DEFAULT_NEW_MODE_ROUTING, instructions = "") => {
      const trimmed = name.trim();
      if (!trimmed) return;
      setActionBusy(true);
      setActionError(null);
      try {
        const res = await createContactMode(gw, {
          ...(contactId ? { contactId } : {}),
          name: trimmed,
          routing,
          instructions,
        });
        setServerWarnings(res.warnings);
        setCreatingMode(false);
        setNewModeName("");
        await refreshModes();
        if (res.mode?.id) setSelectedModeId(res.mode.id);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Couldn't create mode.");
      } finally {
        setActionBusy(false);
      }
    },
    [contactId, gw, refreshModes],
  );

  const handleDuplicateMode = useCallback(
    async (mode: ContactNotificationMode) => {
      const existingNames = new Set(modes.map((m) => m.name.toLowerCase()));
      let candidate = `${mode.name} copy`;
      let n = 2;
      while (existingNames.has(candidate.toLowerCase())) {
        candidate = `${mode.name} copy ${n++}`;
      }
      await handleCreateMode(candidate, mode.routing, mode.instructions);
    },
    [handleCreateMode, modes],
  );

  const handleDeleteMode = useCallback(
    async (modeId: string) => {
      setActionBusy(true);
      setActionError(null);
      try {
        await deleteContactMode(gw, { ...(contactId ? { contactId } : {}), modeId });
        setServerWarnings([]);
        if (selectedModeId === modeId) setSelectedModeId("");
        await refreshModes();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Couldn't delete mode.");
      } finally {
        setActionBusy(false);
      }
    },
    [contactId, gw, refreshModes, selectedModeId],
  );

  const handleAddRow = useCallback(
    async (params: {
      contactId: string;
      channel: string;
      address: string;
      account: string | null;
      label: string | null;
      targetMetadata: Record<string, string> | null;
      verified: boolean;
    }): Promise<boolean> => {
      setActionError(null);
      const res = await gw.request("contacts.channels.add", params);
      if (!res.ok) {
        const errPayload = (res.payload ?? {}) as { message?: string; error?: string };
        setActionError(
          errPayload.message ??
            errPayload.error ??
            (res.error as { message?: string } | undefined)?.message ??
            "Couldn't add channel address.",
        );
        return false;
      }
      await Promise.all([refreshOperatorCard(), refreshDeclarations()]);
      return true;
    },
    [gw, refreshDeclarations, refreshOperatorCard],
  );

  const handleVerifyRow = useCallback(
    async (rowId: string, verified: boolean) => {
      setActionError(null);
      const res = await gw.request("contacts.channels.update", { id: rowId, verified });
      if (!res.ok) {
        const errPayload = (res.payload ?? {}) as { message?: string; error?: string };
        setActionError(
          errPayload.message ??
            errPayload.error ??
            (res.error as { message?: string } | undefined)?.message ??
            "Couldn't update verification.",
        );
        return;
      }
      await refreshOperatorCard();
    },
    [gw, refreshOperatorCard],
  );

  const handleDeleteRow = useCallback(
    async (rowId: string) => {
      setActionError(null);
      const res = await gw.request("contacts.channels.delete", { id: rowId });
      if (!res.ok) {
        const errPayload = (res.payload ?? {}) as { message?: string; error?: string };
        setActionError(
          errPayload.message ??
            errPayload.error ??
            (res.error as { message?: string } | undefined)?.message ??
            "Couldn't remove channel address.",
        );
        return;
      }
      await Promise.all([refreshOperatorCard(), refreshDeclarations()]);
    },
    [gw, refreshDeclarations, refreshOperatorCard],
  );

  const loading = declsLoading && modesLoading && cardLoading;
  const topError = actionError || modesError || declsError;
  const alertHeader = ALERT_TAB_HEADERS[activeTab];

  const stickyHeader = (
    <ResponsiveTabHeader>
      {ALERT_TABS.map((tab) => (
        <ResponsiveTab
          key={tab.key}
          active={activeTab === tab.key}
          onClick={() => {
            setActiveTab(tab.key);
            if (tab.key === "history") void refreshHistory();
          }}
        >
          <span className="hidden sm:inline">{tab.label}</span>
          <span className="sm:hidden">{tab.short}</span>
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  return (
    <PageShell
      padding="px-[var(--page-gutter)] py-6"
      stickyHeader={stickyHeader}
      fullBleedHeader
      pageHeader={
        <PageHeader
          icon={Bell}
          title={alertHeader.title}
          titleAction={<AssistExplainButton prompt={alertHeader.prompt} title="Help with alerts" />}
          description={alertHeader.description}
        />
      }
    >
      <div className="space-y-6">
        {/* Active mode header bar */}
        {!loading && (
          <ActiveModeBanner
            active={activeMode}
            modes={modes}
            busy={actionBusy}
            onSwitch={handleSwitchMode}
            onEndEarly={handleEndEarly}
          />
        )}

        {topError && (
          <Notice tone="danger" accent role="alert">
            <NoticeTitle>Couldn&rsquo;t save or load</NoticeTitle>
            <NoticeText>{topError}</NoticeText>
          </Notice>
        )}

        {unverifiedRows.length > 0 && (
          <Notice tone="warning" accent data-testid="unverified-channels-banner">
            <NoticeTitle>Not verified: alerts to you don&rsquo;t go here until you verify it.</NoticeTitle>
            <NoticeText>
              These channel rows on your contact card are not verified as yours yet, so alerts and flows to you will skip them until verified:
            </NoticeText>
            <ul className="mt-2 space-y-1 text-xs text-foreground">
              {unverifiedRows.map((row) => {
                const label = declById.get(row.channel.trim().toLowerCase())?.label ?? row.channel;
                return (
                  <li key={row.id}>
                    <span className="font-semibold">{label}</span>:{" "}
                    <span className="font-mono">{row.address}</span>
                    {row.label ? <span className="text-muted-foreground"> ({row.label})</span> : null}
                  </li>
                );
              })}
            </ul>
            <div className="mt-2.5 flex flex-wrap items-center gap-3 text-xs">
              <RouterLink
                to={contactId ? `/manage/contacts?contact=${encodeURIComponent(contactId)}` : "/manage/contacts"}
                className="font-semibold text-foreground underline underline-offset-4 hover:text-primary"
              >
                Verify on your contact card
              </RouterLink>
              {activeTab !== "channels" && (
                <button
                  type="button"
                  onClick={() => setActiveTab("channels")}
                  className="font-semibold text-muted-foreground hover:text-foreground underline underline-offset-4"
                >
                  Open Channels &amp; availability
                </button>
              )}
            </div>
          </Notice>
        )}

        {/* Waiting for you -- only renders when non-empty */}
        {pendingRequests.length > 0 && (
          <Notice tone="warning" accent>
            <div className="flex items-center gap-2 mb-4">
              <Inbox className="w-4 h-4 text-[hsl(var(--notice-icon))]" />
              <h2 className="text-sm font-bold text-foreground">Waiting for you</h2>
              <span className="text-xs text-muted-foreground">{pendingRequests.length} pending</span>
            </div>
            <div className="space-y-4">
              {pendingRequests.map((req) => (
                <PendingRow
                  key={req.id}
                  request={req}
                  onRespond={async (answer) => {
                    await respondToRequest(req.id, answer);
                    await refreshHistory();
                  }}
                  onCancel={async () => {
                    await cancelRequest(req.id);
                    await refreshHistory();
                  }}
                />
              ))}
            </div>
          </Notice>
        )}

        {loading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : (
          <>
            {/* Tab 1: Modes & routing */}
            {activeTab === "modes" && (
              <section className="space-y-4">
                {/* Mode selector pills + New mode */}
                <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Notification modes">
                  {modes.map((mode) => {
                    const selected = selectedMode?.id === mode.id;
                    const isActive = activeMode?.modeId === mode.id;
                    return (
                      <button
                        key={mode.id}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        data-mode-pill={mode.id}
                        onClick={() => {
                          setSelectedModeId(mode.id);
                          setServerWarnings([]);
                        }}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-colors",
                          selected
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-card text-foreground hover:bg-accent",
                        )}
                      >
                        <span>{mode.name}</span>
                        {isActive && (
                          <span
                            className={cn(
                              "h-1.5 w-1.5 rounded-full",
                              selected ? "bg-primary-foreground" : "bg-[hsl(var(--status-done))]",
                            )}
                            aria-label="active"
                          />
                        )}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => setCreatingMode((v) => !v)}
                    className="inline-flex items-center gap-1 rounded-full border border-dashed border-border bg-card px-3 py-1.5 text-xs font-semibold text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    New mode
                  </button>
                </div>

                {creatingMode && (
                  <div className="rounded-lg border border-border bg-card p-4 flex flex-wrap items-end gap-2">
                    <div className="flex-1 min-w-[200px] space-y-1">
                      <label htmlFor="new-mode-name" className="text-xs font-medium text-foreground">
                        Custom mode name
                      </label>
                      <Input
                        id="new-mode-name"
                        value={newModeName}
                        onChange={(e) => setNewModeName(e.target.value)}
                        placeholder="e.g. Weekend, On call, Focus"
                        className="h-8 text-sm"
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && newModeName.trim()) {
                            e.preventDefault();
                            void handleCreateMode(newModeName);
                          }
                        }}
                      />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 px-3 text-xs"
                      disabled={actionBusy || !newModeName.trim()}
                      onClick={() => void handleCreateMode(newModeName)}
                    >
                      Create mode
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-8 text-xs"
                      onClick={() => {
                        setCreatingMode(false);
                        setNewModeName("");
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                )}

                {selectedMode ? (
                  <ModeTableEditor
                    mode={selectedMode}
                    active={activeMode}
                    declarations={declarations}
                    operatorRows={operatorRows}
                    serverWarnings={serverWarnings}
                    busy={actionBusy}
                    onSave={handleSaveMode}
                    onSwitchToMode={(id) => handleSwitchMode(id)}
                    onDuplicate={handleDuplicateMode}
                    onDelete={handleDeleteMode}
                    onOpenChannelsTab={() => setActiveTab("channels")}
                  />
                ) : (
                  <div className="rounded-lg border border-dashed border-border bg-card">
                    <EmptyState
                      icon={Bell}
                      title="No notification modes yet"
                      description="Create a mode to decide which channels receive Urgent, Normal, and Low alerts."
                    />
                  </div>
                )}
              </section>
            )}

            {/* Tab 2: Channels & availability */}
            {activeTab === "channels" && (
              <ChannelsAvailabilityTab
                contactId={contactId}
                declarations={declarations}
                operatorRows={operatorRows}
                onAddRow={handleAddRow}
                onVerifyRow={handleVerifyRow}
                onDeleteRow={handleDeleteRow}
                onTestRow={(rowId) =>
                  testContactChannel(gw, { ...(contactId ? { contactId } : {}), rowId })
                }
                onTestSelfRegistered={(channelId) =>
                  testContactChannel(gw, { ...(contactId ? { contactId } : {}), channel: channelId })
                }
              />
            )}

            {/* Tab 3: History */}
            {activeTab === "history" && (
              <section className="space-y-4">
                <div className="flex items-center justify-between">
                  <p className="text-sm text-muted-foreground max-w-2xl">
                    Last 50 asks the operator has received.
                  </p>
                  <button
                    type="button"
                    onClick={() => void refreshHistory()}
                    className="text-xs font-semibold text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    Refresh
                  </button>
                </div>
                {history.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border bg-card">
                    <EmptyState
                      icon={History}
                      title="No alerts yet"
                      description="Operator asks will show up here once your agents or flows need something from you."
                    />
                  </div>
                ) : (
                  <div className="rounded-lg bg-card shadow-surface overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-[color-mix(in_srgb,hsl(var(--muted))_50%,hsl(var(--card)))]">
                        <tr>
                          <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">
                            When
                          </th>
                          <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">
                            Question
                          </th>
                          <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">
                            Result
                          </th>
                          <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">
                            Via
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {history.slice(0, 50).map((r) => (
                          <tr key={r.id} className="border-t border-border hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 text-muted-foreground whitespace-nowrap text-xs">
                              {new Date(r.createdAt).toLocaleString()}
                            </td>
                            <td className="px-4 py-3 text-foreground max-w-[24rem] text-xs">
                              <div className="truncate" title={questionPlain(r.question)}>
                                {questionPlain(r.question)}
                              </div>
                              {isUrgentNotificationLevel(r.urgency) && r.reason?.trim() ? (
                                <div
                                  data-testid="alert-history-reason"
                                  className="truncate text-[11px] font-medium text-destructive mt-0.5"
                                  title={r.reason.trim()}
                                >
                                  Urgent: {r.reason.trim()}
                                </div>
                              ) : null}
                            </td>
                            <td className="px-4 py-3">
                              <span
                                className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                                  r.status === "answered"
                                    ? "bg-[hsl(var(--status-done))/0.12] text-[hsl(var(--status-done))]"
                                    : r.status === "timed_out"
                                      ? "bg-[hsl(var(--status-warn))/0.12] text-[hsl(var(--status-warn))]"
                                      : "bg-muted text-muted-foreground"
                                }`}
                              >
                                {r.status === "answered" ? "replied" : r.status === "timed_out" ? "timed out" : r.status}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-muted-foreground text-xs">{operatorAnswerSource(r)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </PageShell>
  );
}

function PendingRow({
  request,
  onRespond,
  onCancel,
}: {
  request: OperatorRequest;
  onRespond: (answer: string) => Promise<void>;
  onCancel: () => Promise<void>;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  const submit = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await onRespond(text);
      setDraft("");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={cn(noticeClassName({}, false), "px-[14px] py-3")}>
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          {isUrgentNotificationLevel(request.urgency) && request.reason?.trim() ? (
            <p data-testid="alert-request-reason" className="text-xs font-medium text-destructive mb-1 break-words">
              Urgent: {request.reason.trim()}
            </p>
          ) : null}
          <p className="text-sm text-foreground whitespace-pre-wrap break-words leading-relaxed">
            <QuestionTitle text={request.question} />
          </p>
          {request.context?.trim() ? (
            <QuestionContext
              testId="alert-request-context"
              text={request.context}
              className="mt-1 text-sm leading-relaxed text-foreground/80"
            />
          ) : null}
          <p className="text-[11px] text-muted-foreground mt-1.5">
            from {request.source.kind} · {new Date(request.createdAt).toLocaleString()}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void onCancel()}
          className="shrink-0 text-xs font-semibold text-muted-foreground hover:text-destructive cursor-pointer"
        >
          Dismiss
        </button>
      </div>
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void submit();
            }
          }}
          placeholder="Type your reply…"
          className="flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20 transition-colors"
          disabled={sending}
        />
        <button
          type="button"
          onClick={() => void submit()}
          disabled={sending || !draft.trim()}
          className="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-primary text-primary-foreground px-4 py-2 text-sm font-semibold disabled:opacity-50 hover:bg-primary/90 cursor-pointer transition-colors"
        >
          <Send className="w-3.5 h-3.5" />
          Reply
        </button>
      </div>
    </div>
  );
}
