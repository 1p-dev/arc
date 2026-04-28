import { Fragment, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, ChevronDown, ChevronRight, Play, RefreshCw, Search, ShieldOff, Square, TestTube2 } from "lucide-react";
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
  active: "bg-emerald-500/12 text-emerald-700 border-emerald-500/30",
  draft: "bg-amber-500/12 text-amber-700 border-amber-500/30",
  disabled: "bg-slate-500/12 text-slate-500 border-slate-500/30",
};

export interface FlowProvidersTableProps {
  onCountChange?: (count: number) => void;
}

export default function FlowProvidersTable({ onCountChange }: FlowProvidersTableProps) {
  const gw = useContext(GatewayContext);
  const { providers, loading, error, refresh } = useFlowProviders();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [events, setEvents] = useState<Map<string, FlowProviderEvent[]>>(new Map());
  const [runs, setRuns] = useState<Map<string, FlowProviderRun[]>>(new Map());
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [killConfirm, setKillConfirm] = useState(false);

  useEffect(() => {
    onCountChange?.(providers.length);
  }, [providers.length, onCountChange]);

  const filtered = useMemo(() => {
    if (!query) return providers;
    const q = query.toLowerCase();
    return providers.filter((provider) =>
      provider.name.toLowerCase().includes(q) ||
      provider.workspaceId.toLowerCase().includes(q) ||
      provider.kind.toLowerCase().includes(q) ||
      eventTypes(provider).some((type) => type.toLowerCase().includes(q)),
    );
  }, [providers, query]);

  const toggleExpanded = async (provider: FlowProvider) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(provider.id)) next.delete(provider.id);
      else next.add(provider.id);
      return next;
    });
    if (!events.has(provider.id) || !runs.has(provider.id)) await refreshProviderDetails(provider.id);
  };

  const refreshProviderDetails = async (providerId: string) => {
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
  };

  const changeState = async (provider: FlowProvider, active: boolean) => {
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
      <div className="flex flex-wrap items-center justify-between gap-3 py-4">
        <div>
          <div className="text-sm font-medium text-foreground">Trigger providers</div>
          <div className="text-xs text-muted-foreground">Local watchers that can start compiled Flowdown runs.</div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-9 w-72 pl-8 text-sm"
              placeholder="Search providers"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <Button
            variant="outline"
            size="icon"
            onClick={() => void refresh()}
            aria-label="Refresh providers"
            disabled={loading}
            className="h-9 w-9"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setKillConfirm(true)}
            className="h-9 gap-2 border-rose-500/30 text-rose-700 hover:bg-rose-500/10"
          >
            <ShieldOff className="h-4 w-4" />
            Disable all
          </Button>
        </div>
      </div>

      {error && (
        <div className="mb-4 rounded-md border border-rose-500/40 bg-rose-500/8 px-3 py-2 text-sm text-rose-700">
          {error}
        </div>
      )}

      {!loading && filtered.length === 0 && (
        <div className="rounded-md border bg-card py-16 text-center text-sm text-muted-foreground">
          {query ? "No providers match your search." : "No providers found."}
        </div>
      )}

      {filtered.length > 0 && (
        <div className="overflow-hidden rounded-md border bg-card">
          <table className="w-full table-fixed text-sm">
            <thead className="border-b bg-muted/35 text-xs text-muted-foreground">
              <tr>
                <th className="w-10 px-3 py-2"></th>
                <th className="w-[34%] px-3 py-2 text-left font-medium">Provider</th>
                <th className="w-[12%] px-3 py-2 text-left font-medium">State</th>
                <th className="w-[24%] px-3 py-2 text-left font-medium">Events</th>
                <th className="w-[16%] px-3 py-2 text-left font-medium">Limits</th>
                <th className="w-[10%] px-3 py-2 text-left font-medium">Updated</th>
                <th className="w-[80px] px-3 py-2 text-right font-medium">Active</th>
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
                    <tr className="border-b transition-colors hover:bg-muted/25">
                      <td className="px-3 py-3 align-top">
                        <button
                          className="rounded p-1 hover:bg-muted"
                          onClick={() => void toggleExpanded(provider)}
                          aria-label={isOpen ? "Collapse provider" : "Expand provider"}
                        >
                          {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                        </button>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="truncate font-medium leading-5 text-foreground">{provider.name}</div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">
                          {provider.kind} · {shortId(provider.id)}
                        </div>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="flex items-center gap-2">
                          <Badge variant="outline" className={`${STATE_CLASS[provider.state]} px-2 py-0.5 text-xs font-medium`}>
                            {provider.state}
                          </Badge>
                          {provider.lastError && (
                            <span className="inline-flex text-rose-600" title={provider.lastError}>
                              <AlertTriangle className="h-4 w-4" />
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="flex max-w-full flex-wrap gap-1.5">
                          {types.length > 0 ? types.slice(0, 3).map((type) => (
                            <span key={type} className="max-w-full truncate rounded border bg-background px-1.5 py-0.5 text-xs text-muted-foreground">
                              {type}
                            </span>
                          )) : <span className="text-xs text-muted-foreground">None declared</span>}
                          {types.length > 3 && (
                            <span className="rounded border bg-background px-1.5 py-0.5 text-xs text-muted-foreground">
                              +{types.length - 3}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-3 align-top text-xs text-muted-foreground">
                        {formatRateLimit(provider)}
                      </td>
                      <td className="px-3 py-3 align-top text-xs text-muted-foreground">
                        {formatRelative(provider.updatedAt)}
                      </td>
                      <td className="px-3 py-3 text-right align-top">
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
                        <td className="px-3 py-4"></td>
                        <td className="px-3 py-4 align-top" colSpan={6}>
                          <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(360px,0.9fr)]">
                            <section className="space-y-4">
                              <div>
                                <h3 className="text-sm font-medium text-foreground">Provider controls</h3>
                                <div className="mt-2 flex flex-wrap items-center gap-2">
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-8 gap-2"
                                    disabled={busyIds.has(provider.id)}
                                    onClick={() => void runSample(provider)}
                                  >
                                    <TestTube2 className="h-4 w-4" />
                                    Sample
                                  </Button>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-8 gap-2"
                                    disabled={busyIds.has(provider.id) || provider.state !== "active"}
                                    onClick={() => void startProviderRun(provider)}
                                  >
                                    <Play className="h-4 w-4" />
                                    Start
                                  </Button>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-8 gap-2"
                                    disabled={busyIds.has(provider.id) || !hasRunningRun}
                                    onClick={() => void stopProviderRun(provider)}
                                  >
                                    <Square className="h-4 w-4" />
                                    Stop
                                  </Button>
                                </div>
                              </div>

                              <section className="space-y-3">
                                <h3 className="text-sm font-medium text-foreground">Configuration</h3>
                                <DetailItem label="Workspace">
                                  <Link className="font-medium text-primary underline-offset-2 hover:underline" to={workspaceHref(provider.workspaceId)}>
                                    {provider.workspaceId}
                                  </Link>
                                </DetailItem>
                                <DetailItem label="Manifest path" mono>
                                  <Link
                                    className="break-all font-mono text-primary underline-offset-2 hover:underline"
                                    title="Open workspace files"
                                    to={workspaceHref(provider.workspaceId)}
                                  >
                                    {formatProviderPath(provider.path)}
                                  </Link>
                                </DetailItem>
                                <DetailItem label="Credentials" value={credentialNames(provider).join(", ") || "None declared"} />
                                <DetailItem label="Allowed hosts" value={allowedHosts(provider).join(", ") || "None declared"} />
                              </section>
                            </section>

                            <section className="space-y-4">
                              <ProviderRunsList runs={providerRuns} />
                              <ProviderEventsList events={providerEvents} />
                            </section>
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
    </>
  );
}

function DetailItem({
  label,
  value,
  mono = false,
  children,
}: {
  label: string;
  value?: string;
  mono?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="grid gap-1 sm:grid-cols-[120px_minmax(0,1fr)]">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className={`${mono ? "font-mono" : ""} min-w-0 break-words text-sm text-foreground`}>
        {children ?? value}
      </div>
    </div>
  );
}

function ProviderRunsList({ runs }: { runs: FlowProviderRun[] }) {
  const visibleRuns = runs.slice(0, 4);
  return (
    <section>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">Recent runs</h3>
        {visibleRuns.length > 0 && <span className="text-xs text-muted-foreground">{visibleRuns.length} shown</span>}
      </div>
      {runs.length === 0 ? (
        <div className="border-t py-3 text-sm text-muted-foreground">No provider runs recorded.</div>
      ) : (
        <div className="divide-y rounded-md border bg-background">
          {visibleRuns.map((run) => (
            <div key={run.id} className="px-3 py-2 text-sm">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-medium text-foreground">{run.status}</span>
                <span className="text-xs text-muted-foreground">{formatRelative(run.startedAt)}</span>
                {run.pid && <span className="text-xs text-muted-foreground">pid {run.pid}</span>}
              </div>
              {run.lastError && <div className="mt-1 break-words text-xs text-rose-700">{run.lastError}</div>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function ProviderEventsList({ events }: { events: FlowProviderEvent[] }) {
  const visibleEvents = events.slice(0, 6);
  return (
    <section>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">Recent events</h3>
        {visibleEvents.length > 0 && <span className="text-xs text-muted-foreground">{visibleEvents.length} shown</span>}
      </div>
      {events.length === 0 ? (
        <div className="border-t py-3 text-sm text-muted-foreground">No events recorded.</div>
      ) : (
        <div className="divide-y rounded-md border bg-background">
          {visibleEvents.map((event) => (
            <div key={event.id} className="px-3 py-2 text-sm">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-medium text-foreground">{event.eventType}</span>
                <span className="text-xs text-muted-foreground">{formatRelative(event.createdAt)}</span>
                {event.startedRunIds.length > 0 && (
                  <StartedRunLinks runIds={event.startedRunIds} />
                )}
              </div>
              <div className="mt-1 text-xs text-muted-foreground">
                {event.matchedFlowNames.length > 0 ? (
                  <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                    <span>Matched</span>
                    {event.matchedFlowNames.map((flowName) => (
                      <Link
                        key={flowName}
                        className="font-medium text-primary underline-offset-2 hover:underline"
                        to={flowLibraryHref(event.workspaceId, flowName)}
                      >
                        {flowName}
                      </Link>
                    ))}
                  </span>
                ) : "No matched flow"}
              </div>
              {event.droppedReason && (
                <div className="mt-2 rounded border border-amber-500/30 bg-amber-500/8 px-2 py-1.5 text-xs text-amber-800">
                  <span className="font-medium">Blocked: </span>
                  {formatDroppedReason(event.droppedReason)}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function StartedRunLinks({ runIds }: { runIds: string[] }) {
  if (runIds.length === 1) {
    return (
      <Link
        className="rounded border border-emerald-500/30 px-1.5 py-0 text-xs font-medium text-emerald-700 underline-offset-2 hover:bg-emerald-500/10 hover:underline"
        to={`/manage/flows/${encodeURIComponent(runIds[0])}`}
      >
        1 run started
      </Link>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
      <span>{runIds.length} runs started:</span>
      {runIds.map((runId, index) => (
        <Link
          key={runId}
          className="font-medium text-emerald-700 underline-offset-2 hover:underline"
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
