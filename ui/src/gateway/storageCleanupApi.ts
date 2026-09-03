import type { GatewayClient } from "./client";

export const STORAGE_CLEANUP_REQUEST_METHOD = "system.resources.cleanup.request";

export type StorageCleanupRequestResult = {
  delivered: boolean;
  agentId: string;
  sessionKey: string;
  deliveryId: string;
  status: string;
};

type GatewayResponse<T> = {
  ok: boolean;
  payload?: T;
  error?: { message?: string };
};

/**
 * Ask the operator's agent to run a guided storage cleanup. The runtime never
 * deletes anything on this call: it queues a typed system turn, and the agent
 * works to the `storage-cleanup` skill's allowlist with the operator watching.
 *
 * Pass the assist panel's session so the turn arrives where the operator is
 * already looking. The target chat must exist first -- delivery into a session
 * that was never created is rejected.
 */
export async function requestStorageCleanup(
  gateway: GatewayClient,
  target?: { sessionKey?: string; agentId?: string },
): Promise<StorageCleanupRequestResult> {
  const response = (await gateway.request(
    STORAGE_CLEANUP_REQUEST_METHOD,
    target ?? {},
  )) as GatewayResponse<StorageCleanupRequestResult>;
  if (!response.ok || !response.payload) {
    throw new Error(response.error?.message ?? "Couldn't start the storage cleanup");
  }
  return response.payload;
}
