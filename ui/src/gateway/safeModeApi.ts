import type { SafeModeStatus } from "@/monitors/system-resources";
import type { GatewayClient } from "./client";

export const SAFE_MODE_CLEAR_METHOD = "system.resources.safeMode.clear";

type GatewayResponse<T> = {
  ok: boolean;
  payload?: T;
  error?: { message?: string };
};

export type SafeModeClearResult = {
  cleared: boolean;
  safeMode: SafeModeStatus;
};

/** Release a safe-mode hold or breaker lock. ADMIN-scoped on the gateway, so
 *  a non-operator session gets a scope error rather than a silent no-op. */
export async function clearSafeMode(gateway: GatewayClient): Promise<SafeModeClearResult> {
  const response = (await gateway.request(SAFE_MODE_CLEAR_METHOD, {
    by: "control-ui operator",
  })) as GatewayResponse<SafeModeClearResult>;
  if (!response.ok || !response.payload) {
    throw new Error(response.error?.message ?? "Failed to clear safe mode");
  }
  return response.payload;
}
