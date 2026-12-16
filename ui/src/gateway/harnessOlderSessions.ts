import type { GatewayClient } from "./client";
import { HARNESS_POOL_METHOD, type HarnessPoolSession } from "./harnessPool";

export type OlderHarnessSessionsPage = { total: number; sessions: HarnessPoolSession[]; nextCursor?: string };

/**
 * One page of a harness's older sessions (stopped, or idle over a day), asked for only when the operator opens them:
 * the first page with `older: true`, the next ones with the runtime's opaque `cursor`. The live poll carries only the
 * count, so it stays small however many sessions a harness has kept.
 */
export async function readOlderHarnessSessions(
  gw: GatewayClient,
  harness: string,
  cursor?: string,
): Promise<OlderHarnessSessionsPage> {
  const res = await gw.request(HARNESS_POOL_METHOD, cursor ? { harness, cursor } : { harness, older: true });
  if (!res.ok) {
    throw new Error((res.error as { message?: string } | undefined)?.message ?? `${HARNESS_POOL_METHOD} failed`);
  }
  const older = (res.payload as { olderSessions?: Partial<OlderHarnessSessionsPage> } | undefined)?.olderSessions;
  return {
    total: older?.total ?? 0,
    sessions: older?.sessions ?? [],
    ...(older?.nextCursor ? { nextCursor: older.nextCursor } : {}),
  };
}
