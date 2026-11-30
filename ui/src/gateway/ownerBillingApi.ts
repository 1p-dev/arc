import { parseOwnerBillingView, type OwnerBillingMode, type OwnerBillingView } from "@/lib/ownerBilling";

export type OwnerBillingGateway = {
  request: (method: string, params?: unknown) => Promise<{ ok: boolean; payload?: unknown; error?: { message?: string } }>;
};

/** Set or clear the connection-wide default billing mode (and/or clear per-model overrides). Operator-only. */
export async function setConnectionOwnerBilling(
  gw: OwnerBillingGateway,
  profileId: string,
  opts: { mode?: OwnerBillingMode | null; clearModelOverrides?: boolean },
): Promise<OwnerBillingView> {
  const res = await gw.request("providers.setBilling", {
    profileId,
    ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    ...(opts.clearModelOverrides ? { clearModelOverrides: true } : {}),
  });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "request failed");
  }
  const parsed = parseOwnerBillingView((res.payload as { ownerBilling?: unknown } | undefined)?.ownerBilling);
  if (!parsed) {
    throw new Error("unexpected billing response from gateway");
  }
  return parsed;
}

/** Set or clear one per-model billing override on a router or custom connection. Operator-only. */
export async function setModelOwnerBilling(
  gw: OwnerBillingGateway,
  profileId: string,
  modelId: string,
  mode: OwnerBillingMode | null,
): Promise<OwnerBillingView> {
  const res = await gw.request("providers.setModelBilling", { profileId, modelId, mode });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "request failed");
  }
  const parsed = parseOwnerBillingView((res.payload as { ownerBilling?: unknown } | undefined)?.ownerBilling);
  if (!parsed) {
    throw new Error("unexpected billing response from gateway");
  }
  return parsed;
}
