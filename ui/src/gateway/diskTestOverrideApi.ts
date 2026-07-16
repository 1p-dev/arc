import type { GatewayClient } from "./client";
import type {
  DiskSafeguardStatus,
  DiskTestOverrideStatus,
  ResourceSnapshot,
} from "@/monitors/system-resources";

export const DISK_TEST_OVERRIDE_MOUNT_PATH = "development-testing://disk-space-override";
export const DISK_TEST_OVERRIDE_SET_METHOD = "system.resources.diskTestOverride.set";
export const DISK_TEST_OVERRIDE_CLEAR_METHOD = "system.resources.diskTestOverride.clear";

export type DiskTestOverrideMutationResult = {
  diskTestOverride: DiskTestOverrideStatus;
  diskSafeguard: DiskSafeguardStatus;
  snapshot: ResourceSnapshot | null;
};

type GatewayResponse<T> = {
  ok: boolean;
  payload?: T;
  error?: { message?: string };
};

function unwrapMutation(
  response: GatewayResponse<DiskTestOverrideMutationResult>,
  fallback: string,
): DiskTestOverrideMutationResult {
  if (!response.ok || !response.payload) {
    throw new Error(response.error?.message ?? fallback);
  }
  return response.payload;
}

export async function setDiskTestOverride(
  gateway: GatewayClient,
  freePercent: number,
): Promise<DiskTestOverrideMutationResult> {
  const response = (await gateway.request(DISK_TEST_OVERRIDE_SET_METHOD, {
    freePercent,
  })) as GatewayResponse<DiskTestOverrideMutationResult>;
  return unwrapMutation(response, "Couldn't apply the disk test override");
}

export async function clearDiskTestOverride(
  gateway: GatewayClient,
): Promise<DiskTestOverrideMutationResult> {
  const response = (await gateway.request(
    DISK_TEST_OVERRIDE_CLEAR_METHOD,
    {},
  )) as GatewayResponse<DiskTestOverrideMutationResult>;
  return unwrapMutation(response, "Couldn't clear the disk test override");
}
