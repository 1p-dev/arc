/**
 * Gateway RPC helpers for the Use in Arc master switch, capability switches
 * (`providers.setAccountUse`), and router-level pause (`providers.pauseInRouter`).
 */

import type { GatewayClient } from "./client";
import type { AccountUseSetting, AccountUseSwitch } from "@/lib/accountUse";

export async function setAccountUse(
  gw: GatewayClient,
  params: { profileId: string; kind: AccountUseSwitch; allowed: boolean },
): Promise<{ setting?: AccountUseSetting }> {
  const res = await gw.request("providers.setAccountUse", params);
  if (!res.ok) {
    throw new Error(res.error?.message ?? "Could not update account use setting.");
  }
  const payload = (res.payload ?? {}) as {
    setting?: AccountUseSetting;
    agentUse?: AccountUseSetting;
  };
  return { setting: payload.setting ?? payload.agentUse };
}

export async function pauseAccountInRouter(
  gw: GatewayClient,
  params: { profileId: string; paused: boolean },
): Promise<{ paused: boolean }> {
  const res = await gw.request("providers.pauseInRouter", params);
  if (!res.ok) {
    throw new Error(res.error?.message ?? "Could not update router pause state.");
  }
  const payload = (res.payload ?? {}) as { routerPaused?: boolean };
  return { paused: payload.routerPaused ?? params.paused };
}
