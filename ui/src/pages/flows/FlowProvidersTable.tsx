import { Fragment, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useSearchParams } from "react-router-dom";
import { AlertTriangle, ChevronDown, ChevronRight, Lock, Play, RefreshCw, Search, ShieldCheck, ShieldOff, Square, TestTube2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { GatewayContext } from "@/gateway/store";
import ProviderApprovalPane from "@/components/right-panel/ProviderApprovalPane";
import {
  killAllProviders,
  listProviderEvents,
  listProviderRuns,
  sampleProvider,
  setProviderState,
  startProvider,
  stopProvider,
  useFlowProviders,
  type FlowProvider,
  type FlowProviderEvent,
  type FlowProviderRun,
  type FlowProviderState,
} from "@/hooks/useFlowProviders";

const STATE_CLASS: Record<FlowProviderState, string> = {
  active: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))] border-[hsl(var(--status-done)/0.3)]",
  draft: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))] border-[hsl(var(--status-warn)/0.3)]",
  disabled: "bg-slate-500/12 text-slate-500 border-slate-500/30",
};

export interface FlowProvidersTableProps {
  onCountChange?: (count: number) => void;
}

export default function FlowProvidersTable({ onCountChange }: FlowProvidersTableProps) {
  const gw = useContext(GatewayContext);
  const [searchParams] = useSearchParams();
  const { providers, loading, error, refresh } = useFlowProviders();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [events, setEvents] = useState<Map<string, FlowProviderEvent[]>>(new Map());
  const [runs, setRuns] = useState<Map<string, FlowProviderRun[]>>(new Map());
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [killConfirm, setKillConfirm] = useState(false);
  const [reviewProviderId, setReviewProviderId] = useState<string | null>(null);
  const providerParam = searchParams.get("provider")?.trim() ?? "";
  const workspaceParam = searchParams.get("ws")?.trim() ?? "";
  const queryParam = providerParam || searchParams.get("q")?.trim() || "";

  const closeReview = useCallback(() => {
    setReviewProviderId(null);
    void refresh();
  }, [refresh]);

  useEffect(() => {
    onCountChange?.(providers.length);
  }, [providers.length, onCountChange]);

  useEffect(() => {
    if (!reviewProviderId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeReview();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeReview, reviewProviderId]);

  useEffect(() => {
    setQuery(queryParam);
  }, [queryParam]);

  const filtered = useMemo(() => {
    const scoped = workspaceParam
      ? providers.filter((provider) => provider.workspaceId === workspaceParam)
      : providers;
    if (!query) return scoped;
    const q = query.toLowerCase();
    return scoped.filter((provider) =>
      provider.id.toLowerCase().includes(q) ||
      provider.name.toLowerCase().includes(q) ||
      providerDescription(provider).toLowerCase().includes(q) ||
      providerConfigDescription(provider).toLowerCase().includes(q) ||
      provider.workspaceId.toLowerCase().includes(q) ||
      provider.kind.toLowerCase().includes(q) ||
      eventTypes(provider).some((type) => type.toLowerCase().includes(q)),
    );
  }, [providers, query, workspaceParam]);

  const toggleExpanded = async (provider: FlowProvider) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(provider.id)) next.delete(provider.id);
      else next.add(provider.id);
      return next;
    });
    if (!events.has(provider.id) || !runs.has(provider.id)) await refreshProviderDetails(provider.id);
  };

  const refreshProviderDetails = useCallback(async (providerId: string) => {
    const [eventResult, runResult] = await Promise.all([
      listProviderEvents(gw, providerId),
      listProviderRuns(gw, providerId),
    ]);
    if (eventResult.ok) {
      setEvents((prev) => new Map(prev).set(providerId, eventResult.events ?? []));
    } else {
      toast.error(eventResult.error ?? "Failed to load provider events");
    }
    if (runResult.ok) {
      setRuns((prev) => new Map(prev).set(providerId, runResult.runs ?? []));
    } else {
      toast.error(runResult.error ?? "Failed to load provider runs");
    }
  }, [gw]);

  useEffect(() => {
    if (!providerParam || providers.length === 0) return;
    const target = providerParam.toLowerCase();
    const match = providers.find((provider) => {
      if (workspaceParam && provider.workspaceId !== workspaceParam) return false;
      return provider.id.toLowerCase() === target ||
        provider.name.toLowerCase() === target ||
        eventTypes(provider).some((type) => type.toLowerCase() === target);
    });
    if (!match) return;
    setExpanded((prev) => {
      if (prev.has(match.id)) return prev;
      const next = new Set(prev);
      next.add(match.id);
      return next;
    });
    if (!events.has(match.id) || !runs.has(match.id)) void refreshProviderDetails(match.id);
  }, [events, providerParam, providers, refreshProviderDetails, runs, workspaceParam]);

  const changeState = async (provider: FlowProvider, active: boolean) => {
    if (active && provider.state !== "active") {
      setReviewProviderId(provider.id);
      toast.info("Review the provider before activation.");
      return;
    }
    setBusy(provider.id, true);
    const result = await setProviderState(gw, provider.id, active ? "active" : "disabled");
    setBusy(provider.id, false);
    if (result.ok) {
      toast.success(active ? "Provider activated" : "Provider disabled");
      void refresh();
    } else {
      toast.error(result.error ?? "Failed to update provider");
    }
  };

  const confirmKillAll = async () => {
    const result = await killAllProviders(gw);
    setKillConfirm(false);
    if (result.ok) {
      toast.success(`Disabled ${result.disabled ?? 0} provider${result.disabled === 1 ? "" : "s"}`);
      void refresh();
    } else {
      toast.error(result.error ?? "Failed to disable providers");
    }
  };

  const runSample = async (provider: FlowProvider) => {
    setBusy(provider.id, true);
    const result = await sampleProvider(gw, provider.id);
    setBusy(provider.id, false);
    if (result.ok) {
      toast.success("Provider sample started");
      await refreshProviderDetails(provider.id);
    } else {
      toast.error(result.error ?? "Failed to sample provider");
    }
  };

  const startProviderRun = async (provider: FlowProvider) => {
    setBusy(provider.id, true);
    const result = await startProvider(gw, provider.id);
    setBusy(provider.id, false);
    if (result.ok) {
      toast.success("Provider started");
      await refreshProviderDetails(provider.id);
    } else {
      toast.error(result.error ?? "Failed to start provider");
    }
  };

  const stopProviderRun = async (provider: FlowProvider) => {
    setBusy(provider.id, true);
    const result = await stopProvider(gw, provider.id);
    setBusy(provider.id, false);
    if (result.ok) {
      toast.success("Provider stopped");
      await refreshProviderDetails(provider.id);
    } else {
      toast.error(result.error ?? "Failed to stop provider");
    }
  };

  const setBusy = (id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  return (
    <>
      <div className="py-3 flex items-center gap-2 flex-wrap">
        <div className="relative">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            className="pl-8 w-64"
            placeholder="Search providers"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="text-xs text-muted-foreground ml-1 whitespace-nowrap">
          {providers.filter((p) => p.state === "active").length} active · {providers.length} total
        </div>
        <div className="flex-1" />
        <Button
          variant="outline"
          size="sm"
          className="text-rose-700 hover:text-rose-700"
          onClick={() => setKillConfirm(true)}
          disabled={providers.length === 0}
          title="Disable every provider"
        >
          <ShieldOff className="h-4 w-4 mr-1.5" />
          Disable all
        </Button>
        <Button
          variant="outline"
          size="icon"
          onClick={() => void refresh()}
          aria-label="Refresh"
          disabled={loading}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {error && (
        <div className="mb-4 rounded-xl border border-rose-500/40 bg-rose-500/8 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {!loading && filtered.length === 0 && (
        <div className="overflow-hidden rounded-lg border border-border bg-card shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)] py-16 text-center text-sm text-muted-foreground">
          {query ? "No providers match your search." : "No providers found."}
        </div>
      )}

      {filtered.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-border bg-card shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)]">
          <table className="w-full table-fixed text-sm">
            <thead className="bg-muted/50 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
              <tr>
                <th className="w-10 px-4 py-3"></th>
                <th className="w-[34%] px-4 py-3 text-left font-medium">Provider</th>
                <th className="w-[12%] px-4 py-3 text-left font-medium">State</th>
                <th className="w-[24%] px-4 py-3 text-left font-medium">Events</th>
                <th className="w-[16%] px-4 py-3 text-left font-medium">Limits</th>
                <th className="w-[10%] px-4 py-3 text-left font-medium">Updated</th>
                <th className="w-[80px] px-4 py-3 text-right font-medium">Active</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((provider) => {
                const isOpen = expanded.has(provider.id);
                const providerEvents = events.get(provider.id) ?? [];
                const providerRuns = runs.get(provider.id) ?? [];
                const hasRunningRun = providerRuns.some((run) => run.status === "running");
                const types = eventTypes(provider);
                return (
                  <Fragment key={provider.id}>
                    <tr
                      className={`border-b transition-colors cursor-pointer ${isOpen ? "bg-muted/20" : "hover:bg-muted/25"}`}
                      onClick={() => void toggleExpanded(provider)}
                      aria-expanded={isOpen}
                    >
                      <td className="px-3 py-3 align-top text-muted-foreground">
                        {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="flex items-center gap-1.5">
                          {provider.managedBy === "channel-adapter" && (
                            <span
                              className="inline-flex shrink-0 text-muted-foreground"
                              title="Core system: managed by the Player One runtime config. Toggling will edit the channel config directly."
                              aria-label="Core system provider"
                            >
                              <Lock className="h-3.5 w-3.5" />
                            </span>
                          )}
                          <div className="truncate font-medium leading-5 text-foreground">{provider.name}</div>
                        </div>
                        <div className="mt-1 max-w-full truncate text-xs text-muted-foreground" title={providerDescription(provider)}>
                          {providerDescription(provider)}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                          {provider.kind} · {shortId(provider.id)}
                        </div>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="flex items-center gap-2">
                          <Badge variant="outline" className={`${STATE_CLASS[provider.state]} text-[11px] px-1.5 py-0 font-mono`}>
                            {provider.state}
                          </Badge>
                          {provider.lastError && (
                            <span className="inline-flex text-rose-600" title={provider.lastError}>
                              <AlertTriangle className="h-3.5 w-3.5" />
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="flex max-w-full flex-wrap gap-1">
                          {types.length > 0 ? types.slice(0, 3).map((type) => (
                            <Badge key={type} variant="outline" className="font-mono text-[11px] px-1.5 py-0 max-w-full truncate">
                              {type}
                            </Badge>
                          )) : <span className="text-xs text-muted-foreground">none</span>}
                          {types.length > 3 && (
                            <Badge variant="outline" className="text-[11px] px-1.5 py-0">
                              +{types.length - 3}
                            </Badge>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-3 align-top text-xs text-muted-foreground">
                        {formatRateLimit(provider)}
                      </td>
                      <td className="px-3 py-3 align-top text-xs text-muted-foreground">
                        {formatRelative(provider.updatedAt)}
                      </td>
                      <td
                        className="px-3 py-3 text-right align-top"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Switch
                          checked={provider.state === "active"}
                          disabled={busyIds.has(provider.id)}
                          onCheckedChange={(checked) => void changeState(provider, checked)}
                          aria-label={provider.state === "active" ? "Disable provider" : "Activate provider"}
                        />
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="border-b bg-muted/10">
                        <td></td>
                        <td className="px-3 py-3 align-top" colSpan={6}>
                          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 items-start">
                            <div className="space-y-3 min-w-0">
                              <DetailBlock label="Description">
                                <div className="max-w-prose text-foreground">
                                  {providerDescription(provider)}
                                </div>
                              </DetailBlock>
                              <DetailBlock label="Configuration">
                                <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-1">
                                  <KV label="Workspace">
                                    <Link
                                      to={workspaceHref(provider.workspaceId)}
                                      className="text-primary underline-offset-2 hover:underline"
                                    >
                                      {provider.workspaceId}
                                    </Link>
                                  </KV>
                                  <KV label="Manifest" mono>
                                    <Link
                                      to={workspaceHref(provider.workspaceId)}
                                      className="text-primary underline-offset-2 hover:underline break-all"
                                      title={provider.path}
                                    >
                                      {formatProviderPath(provider.path)}
                                    </Link>
                                  </KV>
                                  {providerConfigDescription(provider) && (
                                    <KV label="Config">
                                      {providerConfigDescription(provider)}
                                    </KV>
                                  )}
                                  <KV label="Credentials">
                                    {credentialNames(provider).join(", ") || <span className="text-muted-foreground">None declared</span>}
                                  </KV>
                                  <KV label="Allowed hosts">
                                    {allowedHosts(provider).join(", ") || <span className="text-muted-foreground">None declared</span>}
                                  </KV>
                                </dl>
                              </DetailBlock>
                              <DetailBlock label="Controls">
                                <div className="flex items-center gap-1 flex-wrap">
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-7 gap-1.5"
                                    onClick={() => setReviewProviderId(provider.id)}
                                  >
                                    <ShieldCheck className="h-3.5 w-3.5" />
                                    Review
                                  </Button>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-7 gap-1.5"
                                    disabled={busyIds.has(provider.id)}
                                    onClick={() => void runSample(provider)}
                                  >
                                    <TestTube2 className="h-3.5 w-3.5" />
                                    Sample
                                  </Button>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-7 gap-1.5"
                                    disabled={busyIds.has(provider.id) || provider.state !== "active"}
                                    onClick={() => void startProviderRun(provider)}
                                  >
                                    <Play className="h-3.5 w-3.5" />
                                    Start
                                  </Button>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-7 gap-1.5"
                                    disabled={busyIds.has(provider.id) || !hasRunningRun}
                                    onClick={() => void stopProviderRun(provider)}
                                  >
                                    <Square className="h-3.5 w-3.5" />
                                    Stop
                                  </Button>
                                </div>
                              </DetailBlock>
                            </div>
                            <div className="space-y-3 min-w-0">
                              <ProviderRunsList runs={providerRuns} />
                              <ProviderEventsList events={providerEvents} />
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <AlertDialog open={killConfirm} onOpenChange={setKillConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disable all providers</AlertDialogTitle>
            <AlertDialogDescription>
              This stops provider events from starting new flow runs until providers are reactivated.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmKillAll}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Disable all
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {reviewProviderId && typeof document !== "undefined" && createPortal(
        <div className="fixed inset-0 z-[200] flex justify-end">
          <button
            type="button"
            className="absolute inset-0 cursor-default bg-black/20 animate-in fade-in duration-150"
            onClick={closeReview}
            aria-label="Close provider review"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Provider review"
            className="relative z-10 h-full w-full max-w-2xl border-l bg-background shadow-xl animate-in slide-in-from-right duration-200 ease-out"
            onClick={(event) => event.stopPropagation()}
          >
            <ProviderApprovalPane providerId={reviewProviderId} onClose={closeReview} />
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

// Shared block: label + content, no panel. The expanded row's bg-muted/10
// already provides enough visual separation; nesting borders inside it
// produces panel-on-panel noise.
function DetailBlock({ label, right, children }: { label: string; right?: ReactNode; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
        {right && <div className="text-[11px] text-muted-foreground">{right}</div>}
      </div>
      <div className="text-[12px]">{children}</div>
    </div>
  );
}

function KV({ label, children, mono }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={mono ? "font-mono text-foreground min-w-0 break-words" : "text-foreground min-w-0 break-words"}>
        {children}
      </dd>
    </>
  );
}

function ProviderRunsList({ runs }: { runs: FlowProviderRun[] }) {
  const visibleRuns = runs.slice(0, 4);
  return (
    <DetailBlock
      label="Recent runs"
      right={visibleRuns.length > 0 ? `${visibleRuns.length} shown` : undefined}
    >
      {runs.length === 0 ? (
        <div className="text-muted-foreground">No provider runs recorded.</div>
      ) : (
        <div className="divide-y divide-border/50">
          {visibleRuns.map((run) => (
            <div key={run.id} className="py-1.5 first:pt-0 last:pb-0">
              <div className="flex items-center gap-2 flex-wrap">
                <Badge variant="outline" className="font-mono text-[11px] px-1.5 py-0">{run.status}</Badge>
                <span className="text-muted-foreground">{formatRelative(run.startedAt)}</span>
                {run.pid && <span className="font-mono text-[11px] text-muted-foreground">pid {run.pid}</span>}
              </div>
              {run.lastError && <div className="mt-1 break-words text-[11px] text-rose-700">{run.lastError}</div>}
            </div>
          ))}
        </div>
      )}
    </DetailBlock>
  );
}

function ProviderEventsList({ events }: { events: FlowProviderEvent[] }) {
  const visibleEvents = events.slice(0, 6);
  return (
    <DetailBlock
      label="Recent events"
      right={visibleEvents.length > 0 ? `${visibleEvents.length} shown` : undefined}
    >
      {events.length === 0 ? (
        <div className="text-muted-foreground">No events recorded.</div>
      ) : (
        <div className="divide-y divide-border/50">
          {visibleEvents.map((event) => (
            <div key={event.id} className="py-1.5 first:pt-0 last:pb-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-mono text-foreground truncate">{event.eventType}</span>
                <span className="text-muted-foreground">{formatRelative(event.createdAt)}</span>
                {event.startedRunIds.length > 0 && <StartedRunLinks runIds={event.startedRunIds} />}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {event.matchedFlowNames.length > 0 ? (
                  <span className="flex items-center gap-1 flex-wrap">
                    <span>Matched</span>
                    {event.matchedFlowNames.map((flowName) => (
                      <Link
                        key={flowName}
                        className="text-primary underline-offset-2 hover:underline"
                        to={flowLibraryHref(event.workspaceId, flowName)}
                      >
                        {flowName}
                      </Link>
                    ))}
                  </span>
                ) : "No matched flow"}
              </div>
              {event.droppedReason && (
                <div className="mt-1.5 rounded border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] px-2 py-1 text-[11px] text-[hsl(var(--status-warn))]">
                  <span className="font-medium">Blocked: </span>
                  {formatDroppedReason(event.droppedReason)}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </DetailBlock>
  );
}

function StartedRunLinks({ runIds }: { runIds: string[] }) {
  if (runIds.length === 1) {
    return (
      <Link to={`/manage/flows/${encodeURIComponent(runIds[0])}`}>
        <Badge variant="outline" className="bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))] border-[hsl(var(--status-done)/0.3)] text-[10px] px-1.5 py-0 hover:bg-[hsl(var(--status-done)/0.12)]">
          1 run started
        </Badge>
      </Link>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
      <span>{runIds.length} runs:</span>
      {runIds.map((runId, index) => (
        <Link
          key={runId}
          className="text-[hsl(var(--status-done))] underline-offset-2 hover:underline"
          to={`/manage/flows/${encodeURIComponent(runId)}`}
        >
          #{index + 1}
        </Link>
      ))}
    </span>
  );
}

function eventTypes(provider: FlowProvider): string[] {
  const value = provider.manifest.eventTypes;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function allowedHosts(provider: FlowProvider): string[] {
  const value = provider.manifest.allowedHosts;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function credentialNames(provider: FlowProvider): string[] {
  const value = provider.manifest.requiredCredentials;
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (item && typeof item === "object" && "name" in item) return String((item as { name: unknown }).name);
      return typeof item === "string" ? item : "";
    })
    .filter(Boolean);
}

function providerDescription(provider: FlowProvider): string {
  if (provider.description?.trim()) return provider.description.trim();
  const value = provider.manifest.description;
  if (typeof value === "string" && value.trim()) return value.trim();
  const types = eventTypes(provider);
  return types.length > 0
    ? `Emits ${types.slice(0, 3).join(", ")}${types.length > 3 ? ", and other" : ""} events.`
    : "No provider description available.";
}

function providerConfigDescription(provider: FlowProvider): string {
  const manifest = provider.manifest;
  const direct = stringField(manifest.configDescription) ||
    stringField(manifest.configurationDescription);
  if (direct) return direct;

  const config = isRecord(manifest.config) ? stringField(manifest.config.description) : "";
  if (config) return config;

  const sources = Array.isArray(manifest.sources) ? manifest.sources : [];
  const sourceDescriptions = sources
    .map((source) => isRecord(source) ? stringField(source.description) : "")
    .filter(Boolean);
  if (sourceDescriptions.length === 1) return sourceDescriptions[0];
  if (sourceDescriptions.length > 1) {
    return `Configures ${sourceDescriptions.length} provider sources: ${sourceDescriptions.slice(0, 2).join("; ")}${sourceDescriptions.length > 2 ? "; ..." : ""}`;
  }

  return "";
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function workspaceHref(workspaceId: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}`;
}

function flowLibraryHref(workspaceId: string, flowName: string): string {
  const params = new URLSearchParams({ ws: workspaceId, flow: flowName });
  return `/manage/flows/library?${params.toString()}`;
}

function formatRateLimit(provider: FlowProvider): string {
  const value = provider.manifest.rateLimit;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "—";
  const record = value as Record<string, unknown>;
  const parts = [];
  if (typeof record.maxEventsPerMinute === "number") parts.push(`${record.maxEventsPerMinute} events/min`);
  if (typeof record.maxRunsPerMinute === "number") parts.push(`${record.maxRunsPerMinute} runs/min`);
  return parts.join(" · ") || "—";
}

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function formatProviderPath(path: string): string {
  const marker = "/workspaces/";
  const idx = path.indexOf(marker);
  if (idx >= 0) {
    const parts = path.slice(idx + marker.length).split("/");
    if (parts.length > 1) return parts.slice(1).join("/");
  }
  return path;
}

function formatDroppedReason(reason: string): string {
  const known: Record<string, string> = {
    no_matching_flow_trigger: "No active flow trigger matched this provider event.",
    provider_disabled: "The provider is disabled.",
    provider_draft: "The provider is still in draft mode.",
    provider_rate_limited: "The provider exceeded its event rate limit.",
    provider_run_rate_limited: "The provider exceeded its run rate limit.",
    flow_dispatch_failed: "Flow dispatch failed.",
  };
  return known[reason] ?? reason.replace(/_/g, " ");
}

function formatRelative(iso: string | null): string {
  if (!iso) return "—";
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return "just now";
  const s = Math.floor(diff / 1000);
  if (s < 45) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
