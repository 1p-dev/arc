/**
 * When a paired computer was last recorded, assembled from the stamps that do
 * exist.
 *
 * Nothing in the pairing store records a disconnection, so this is a floor and
 * never a disconnect time: each auth token's last use, plus the pairing dates.
 * A computer that connected this morning and dropped ten minutes ago answers
 * with this morning. Callers that need the real moment read the gateway's own
 * stamp first (`gateway/node-last-disconnect.ts`) and fall back to this, which
 * is why the wording differs between the two.
 *
 * `agents/tools/nodes-tool.devices.ts` computes the same answer from the
 * `device.pair.list` RPC shape, where tokens arrive as an array of summaries
 * rather than the store's map. Both shapes are read here so the listing and the
 * failure messages cannot drift apart.
 */

export type PairedLastSeenRow = {
  approvedAtMs?: unknown;
  createdAtMs?: unknown;
  tokens?: unknown;
};

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The latest of the stamps given, or undefined when none of them is a number. */
export function maxStamp(...values: Array<number | undefined>): number | undefined {
  const stamps = values.map(finite).filter((value): value is number => value !== undefined);
  return stamps.length > 0 ? Math.max(...stamps) : undefined;
}

function tokenStamps(tokens: unknown): number[] {
  const rows = Array.isArray(tokens) ? tokens : typeof tokens === "object" && tokens ? Object.values(tokens) : [];
  return rows
    .map((token) => finite((token as { lastUsedAtMs?: unknown } | undefined)?.lastUsedAtMs))
    .filter((value): value is number => value !== undefined);
}

export function pairedLastSeenMs(row: PairedLastSeenRow | undefined, liveConnectedAtMs?: number): number | undefined {
  if (!row) {
    return finite(liveConnectedAtMs);
  }
  return maxStamp(
    ...tokenStamps(row.tokens),
    finite(row.approvedAtMs),
    finite(row.createdAtMs),
    finite(liveConnectedAtMs),
  );
}
