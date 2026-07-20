export type GatewayClientUsageWindow = {
  totalTokens: number;
  calls: number;
};

export type GatewayClientUsage = {
  tag: string;
  activeNow: boolean;
  callsPerMin: number;
  hour: GatewayClientUsageWindow;
  day: GatewayClientUsageWindow;
};

function nonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/** Normalise the deliberately small `usage.clients` response at the UI seam. */
export function normaliseGatewayClients(payload: unknown): GatewayClientUsage[] {
  const raw = (payload as { clients?: unknown } | null)?.clients;
  if (!Array.isArray(raw)) return [];

  return raw
    .filter(
      (client): client is Record<string, unknown> & { tag: string } =>
        typeof client === "object" &&
        client !== null &&
        typeof (client as { tag?: unknown }).tag === "string" &&
        (client as { tag: string }).tag.trim().length > 0,
    )
    .map((client) => {
      const hour = client.hour as Record<string, unknown> | null | undefined;
      const day = client.day as Record<string, unknown> | null | undefined;
      return {
        tag: client.tag.trim(),
        activeNow: client.activeNow === true,
        callsPerMin: nonNegativeNumber(client.callsPerMin),
        hour: {
          totalTokens: nonNegativeNumber(hour?.totalTokens), // secret-scan-ok: usage count, not a credential
          calls: nonNegativeNumber(hour?.calls),
        },
        day: {
          totalTokens: nonNegativeNumber(day?.totalTokens), // secret-scan-ok: usage count, not a credential
          calls: nonNegativeNumber(day?.calls),
        },
      };
    })
    .sort((a, b) => {
      if ((a.tag === "fold") !== (b.tag === "fold")) return a.tag === "fold" ? -1 : 1;
      return b.day.totalTokens - a.day.totalTokens || a.tag.localeCompare(b.tag);
    });
}

export function summariseGatewayClients(clients: GatewayClientUsage[] | null): {
  activeClients: number;
  callsPerMinute: number;
  dayTokens: number;
} {
  if (!clients) return { activeClients: 0, callsPerMinute: 0, dayTokens: 0 };
  return clients.reduce(
    (summary, client) => ({
      activeClients: summary.activeClients + (client.activeNow ? 1 : 0),
      callsPerMinute: summary.callsPerMinute + (client.activeNow ? client.callsPerMin : 0),
      dayTokens: summary.dayTokens + client.day.totalTokens, // secret-scan-ok: usage count, not a credential
    }),
    { activeClients: 0, callsPerMinute: 0, dayTokens: 0 },
  );
}
