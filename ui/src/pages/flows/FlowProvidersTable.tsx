import { Fragment, useContext, useEffect, useMemo, useState } from "react";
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
        <Button
          variant="outline"
          size="icon"
          onClick={() => void refresh()}
          aria-label="Refresh"
          disabled={loading}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setKillConfirm(true)}
          className="gap-2 text-rose-700 border-rose-500/30 hover:bg-rose-500/10"
        >
          <ShieldOff className="h-4 w-4" />
          Disable all
        </Button>
      </div>

      {error && (
        <div className="mb-4 rounded-md border border-rose-500/40 bg-rose-500/8 px-3 py-2 text-sm text-rose-700">
          {error}
        </div>
      )}

      {!loading && filtered.length === 0 && (
        <div className="py-16 text-center text-sm text-muted-foreground">
          {query ? "No providers match your search." : "No providers found."}
        </div>
      )}

      {filtered.length > 0 && (
        <div className="overflow-hidden rounded-md border bg-card">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-[11px] uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="w-8 px-2 py-1.5"></th>
                <th className="text-left font-medium px-2 py-1.5">Provider</th>
                <th className="text-left font-medium px-2 py-1.5">State</th>
                <th className="text-left font-medium px-2 py-1.5">Events</th>
                <th className="text-left font-medium px-2 py-1.5">Limits</th>
                <th className="text-left font-medium px-2 py-1.5">Updated</th>
                <th className="w-20 px-2 py-1.5"></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((provider) => {
                const isOpen = expanded.has(provider.id);
                const providerEvents = events.get(provider.id) ?? [];
                const providerRuns = runs.get(provider.id) ?? [];
                const hasRunningRun = providerRuns.some((run) => run.status === "running");
                return (
                  <Fragment key={provider.id}>
                    <tr key={provider.id} className="border-t hover:bg-muted/30 transition-colors">
                      <td className="px-2 py-1">
                        <button
                          className="p-1 rounded hover:bg-muted"
                          onClick={() => void toggleExpanded(provider)}
                          aria-label={isOpen ? "Collapse provider" : "Expand provider"}
                        >
                          {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                        </button>
                      </td>
                      <td className="px-2 py-1">
                        <div className="font-medium leading-tight">{provider.name}</div>
                        <div className="text-[11px] text-muted-foreground truncate max-w-[320px]">
                          {provider.kind} · {provider.workspaceId}
                        </div>
                      </td>
                      <td className="px-2 py-1 whitespace-nowrap">
                        <Badge variant="outline" className={`${STATE_CLASS[provider.state]} text-[11px] px-1.5 py-0`}>
                          {provider.state}
                        </Badge>
                        {provider.lastError && (
                          <span className="ml-1.5 inline-flex align-middle text-rose-600" title={provider.lastError}>
                            <AlertTriangle className="h-3.5 w-3.5" />
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-1 text-muted-foreground">
                        {eventTypes(provider).join(", ") || "—"}
                      </td>
                      <td className="px-2 py-1 text-muted-foreground">
                        {formatRateLimit(provider)}
                      </td>
                      <td className="px-2 py-1 text-muted-foreground whitespace-nowrap">
                        {formatRelative(provider.updatedAt)}
                      </td>
                      <td className="px-2 py-1 text-right">
                        <Switch
                          checked={provider.state === "active"}
                          disabled={busyIds.has(provider.id)}
                          onCheckedChange={(checked) => void changeState(provider, checked)}
                          aria-label={provider.state === "active" ? "Disable provider" : "Activate provider"}
                        />
                      </td>
                    </tr>
                    {isOpen && (
                      <tr key={`${provider.id}:details`} className="border-t bg-muted/15">
                        <td className="px-2 py-3"></td>
                        <td className="px-2 py-3 align-top" colSpan={3}>
                          <div className="space-y-2">
                            <div className="flex items-center gap-2 flex-wrap">
                              <Button
                                variant="outline"
                                size="sm"
                                className="gap-2"
                                disabled={busyIds.has(provider.id)}
                                onClick={() => void runSample(provider)}
                              >
                                <TestTube2 className="h-4 w-4" />
                                Sample
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                className="gap-2"
                                disabled={busyIds.has(provider.id) || provider.state !== "active"}
                                onClick={() => void startProviderRun(provider)}
                              >
                                <Play className="h-4 w-4" />
                                Start
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                className="gap-2"
                                disabled={busyIds.has(provider.id) || !hasRunningRun}
                                onClick={() => void stopProviderRun(provider)}
                              >
                                <Square className="h-4 w-4" />
                                Stop
                              </Button>
                            </div>
                            <div>
                              <div className="text-[11px] uppercase tracking-wide text-muted-foreground">Path</div>
                              <div className="font-mono text-xs break-all">{provider.path}</div>
                            </div>
                            <div>
                              <div className="text-[11px] uppercase tracking-wide text-muted-foreground">Credentials</div>
                              <div className="text-xs text-muted-foreground">{credentialNames(provider).join(", ") || "None declared"}</div>
                            </div>
                            <div>
                              <div className="text-[11px] uppercase tracking-wide text-muted-foreground">Allowed hosts</div>
                              <div className="text-xs text-muted-foreground">{allowedHosts(provider).join(", ") || "None declared"}</div>
                            </div>
                          </div>
                        </td>
                        <td className="px-2 py-3 align-top" colSpan={3}>
                          <div className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">Recent runs</div>
                          {providerRuns.length === 0 ? (
                            <div className="text-xs text-muted-foreground mb-3">No provider runs recorded.</div>
                          ) : (
                            <div className="space-y-1 mb-3">
                              {providerRuns.slice(0, 3).map((run) => (
                                <div key={run.id} className="text-xs rounded border bg-background px-2 py-1">
                                  <div className="flex items-center gap-2">
                                    <span className="font-medium">{run.status}</span>
                                    <span className="text-muted-foreground">{formatRelative(run.startedAt)}</span>
                                    {run.pid && <span className="text-muted-foreground">pid {run.pid}</span>}
                                  </div>
                                  {run.lastError && <div className="text-rose-600 truncate">{run.lastError}</div>}
                                </div>
                              ))}
                            </div>
                          )}
                          <div className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">Recent events</div>
                          {providerEvents.length === 0 ? (
                            <div className="text-xs text-muted-foreground">No events recorded.</div>
                          ) : (
                            <div className="space-y-1">
                              {providerEvents.slice(0, 5).map((event) => (
                                <div key={event.id} className="text-xs rounded border bg-background px-2 py-1">
                                  <div className="flex items-center gap-2">
                                    <span className="font-medium">{event.eventType}</span>
                                    <span className="text-muted-foreground">{formatRelative(event.createdAt)}</span>
                                    {event.droppedReason && (
                                      <Badge variant="outline" className="text-[10px] px-1 py-0 border-amber-500/30 text-amber-700">
                                        {event.droppedReason}
                                      </Badge>
                                    )}
                                  </div>
                                  <div className="text-muted-foreground truncate">
                                    {event.matchedFlowNames.length > 0
                                      ? `Matched ${event.matchedFlowNames.join(", ")}`
                                      : "No matched flow"}
                                    {event.startedRunIds.length > 0 ? ` · ${event.startedRunIds.length} run started` : ""}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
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

function formatRateLimit(provider: FlowProvider): string {
  const value = provider.manifest.rateLimit;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "—";
  const record = value as Record<string, unknown>;
  const parts = [];
  if (typeof record.maxEventsPerMinute === "number") parts.push(`${record.maxEventsPerMinute} events/min`);
  if (typeof record.maxRunsPerMinute === "number") parts.push(`${record.maxRunsPerMinute} runs/min`);
  return parts.join(" · ") || "—";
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
