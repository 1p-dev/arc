import { Brain, Plug } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import {
  normaliseGatewayClients,
  summariseGatewayClients,
  type GatewayClientUsage,
} from "@/lib/gateway-client-usage";

const CLIENT_USAGE_POLL_ACTIVE_MS = 4_000;
const CLIENT_USAGE_POLL_IDLE_MS = 30_000;

/** Live passthrough usage, kept fast while requests are in flight and slow while idle. */
export function useGatewayClients(): GatewayClientUsage[] | null {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [clients, setClients] = useState<GatewayClientUsage[] | null>(null);
  const fetchIdRef = useRef(0);

  const refresh = useCallback(() => {
    if (status !== "connected") return;
    const fetchId = ++fetchIdRef.current;
    void (async () => {
      try {
        const response = await gw.request("usage.clients", {});
        if (fetchId !== fetchIdRef.current || !response.ok) return;
        setClients(normaliseGatewayClients(response.payload));
      } catch {
        // Keep the last good in-memory snapshot during a transient reconnect.
      }
    })();
  }, [gw, status]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(
    () => () => {
      fetchIdRef.current += 1;
    },
    [],
  );

  const anyActive = clients?.some((client) => client.activeNow) ?? false;
  useVisiblePolling(
    refresh,
    status === "connected",
    anyActive ? CLIENT_USAGE_POLL_ACTIVE_MS : CLIENT_USAGE_POLL_IDLE_MS,
  );

  return clients;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(0)}k`;
  return String(tokens);
}

function describeGatewayClient(tag: string): { label: string; description?: string } {
  if (tag === "fold") {
    return {
      label: "Memory indexing",
      description: "Keeps searchable memory up to date.",
    };
  }
  return { label: tag === "unknown" ? "Unidentified client" : tag };
}

function GatewayClientsPanel({
  clients,
  onOpenFold,
}: {
  clients: GatewayClientUsage[] | null;
  onOpenFold?: () => void;
}) {
  if (clients === null) {
    return <p className="px-3 py-3 text-xs text-muted-foreground">Loading service usage…</p>;
  }

  if (clients.length === 0) {
    return (
      <p className="px-3 py-3 text-xs text-muted-foreground">
        Background services will appear here when they use language or search tools.
      </p>
    );
  }

  return (
    <div className="divide-y divide-border/70">
      {clients.map((client) => {
        const { label, description } = describeGatewayClient(client.tag);
        return (
          <div key={client.tag} className="space-y-2 px-3 py-3">
            <div className="flex items-center justify-between gap-3">
              <span className="min-w-0 truncate text-xs font-semibold text-foreground">{label}</span>
              <span
                className={`shrink-0 text-[10px] font-medium tabular-nums ${
                  client.activeNow ? "text-primary" : "text-muted-foreground"
                }`}
              >
                {client.activeNow ? `Active · ${client.callsPerMin}/min` : "Idle"}
              </span>
            </div>
            {(
              [
                { label: "Last hour", bucket: client.hour },
                { label: "Last 24 hours", bucket: client.day },
              ] as const
            ).map(({ label: windowLabel, bucket }) => (
              <div key={windowLabel} className="flex flex-col gap-0.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-medium text-foreground">{windowLabel}</span>
                  <span className="text-xs font-semibold tabular-nums text-foreground">
                    {bucket.totalTokens > 0 ? formatTokenCount(bucket.totalTokens) : "—"}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                  <span>tokens</span>
                  <span className="tabular-nums">
                    {bucket.calls} call{bucket.calls === 1 ? "" : "s"}
                  </span>
                </div>
              </div>
            ))}
            {description ? <p className="text-[10px] text-muted-foreground/70">{description}</p> : null}
            {client.tag === "fold" && onOpenFold ? (
              <button
                type="button"
                onClick={onOpenFold}
                className="inline-flex min-h-8 items-center gap-1.5 text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Brain className="h-3.5 w-3.5" aria-hidden="true" />
                View Fold
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** The label for the Background services tab: the same glyph and live summary
 *  the collapsible row used to carry, now sitting in the tab strip beside the
 *  providers. Kept here so the summary wording has one definition. */
/**
 * The Background services tile's face, in the provider tiles' three rows
 * (private-repo/1p/plans/ui-shell/ B61): the plug glyph where a provider's logo sits, the
 * readout in the value's type ("idle" and the loading "…" quiet, the active
 * count in the foreground) and an invisible meter, so the readout sits on the
 * providers' line. The tile itself is the strip's trigger, which lays the rows
 * out. Only the glyph pulses while something is active; nothing with text in
 * it fades.
 */
export function PassthroughTabLabel({ clients }: { clients: GatewayClientUsage[] | null }) {
  const summary = useMemo(() => summariseGatewayClients(clients), [clients]);
  const active = summary.activeClients > 0;
  return (
    <>
      <span className="flex h-3.5 items-center justify-center">
        <span
          className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] bg-primary ${
            active ? "motion-safe:animate-pulse" : ""
          }`}
        >
          <Plug className="h-2.5 w-2.5 text-primary-foreground" strokeWidth={2.5} aria-hidden />
        </span>
      </span>
      <span
        className={`whitespace-nowrap text-[12.5px] leading-none tabular-nums tracking-[-0.015em] ${
          active ? "font-semibold text-foreground" : "font-medium text-muted-foreground"
        }`}
      >
        {clients === null ? "…" : active ? `${summary.activeClients}` : "idle"}
      </span>
      <span aria-hidden className="invisible flex h-[3px] w-12">
        <span className="flex-1" />
      </span>
    </>
  );
}

export function PassthroughIndicatorView({
  clients,
  onOpenFold,
}: {
  clients: GatewayClientUsage[] | null;
  onOpenFold?: () => void;
}) {
  const summary = useMemo(() => summariseGatewayClients(clients), [clients]);
  const active = summary.activeClients > 0;
  const summaryLabel =
    clients === null
      ? "Loading…"
      : active
        ? `${summary.activeClients} active · ${summary.callsPerMinute}/min`
        : summary.dayTokens > 0
          ? `${formatTokenCount(summary.dayTokens)} / 24h`
          : "Idle";

  return (
    <section aria-label="Background service usage">
      <div className="flex items-center gap-2.5 border-b border-border px-3 py-2.5">
        <span
          className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary ${
            active ? "motion-safe:animate-pulse ring-2 ring-primary/40" : ""
          }`}
        >
          <Plug className="h-4 w-4 text-primary-foreground" strokeWidth={2.5} aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-xs font-semibold text-foreground">Background services</span>
          <span className="block text-[10px] text-muted-foreground">Indexing and other services</span>
        </span>
        <span
          className={`shrink-0 text-[10px] font-medium tabular-nums ${
            active ? "text-primary" : "text-muted-foreground"
          }`}
        >
          {summaryLabel}
        </span>
      </div>
      <GatewayClientsPanel clients={clients} onOpenFold={onOpenFold} />
    </section>
  );
}

/** The former header passthrough indicator, now grouped after provider details. */
export function PassthroughIndicator({ onOpenFold }: { onOpenFold?: () => void }) {
  const clients = useGatewayClients();
  return <PassthroughIndicatorView clients={clients} onOpenFold={onOpenFold} />;
}
