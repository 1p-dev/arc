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
 * Ask the operator's agent to run a guided storage cleanup. The gateway never
 * deletes anything on this call: it queues a typed system turn, and the agent
 * works to the `storage-cleanup` skill's allowlist with the operator watching.
 */
export async function requestStorageCleanup(
  gateway: GatewayClient,
): Promise<StorageCleanupRequestResult> {
  const response = (await gateway.request(
    STORAGE_CLEANUP_REQUEST_METHOD,
    {},
  )) as GatewayResponse<StorageCleanupRequestResult>;
  if (!response.ok || !response.payload) {
    throw new Error(response.error?.message ?? "Couldn't start the storage cleanup");
  }
  return response.payload;
}
