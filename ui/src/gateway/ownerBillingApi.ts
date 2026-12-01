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

/** The refusal's reason when the accounts behind the router changed since the confirm showed them. */
export const ROUTER_BILLING_CHANGED = "router_billing_changed";

/**
 * Sets the accounts behind one router to Flat rate at once (router full integration S6), bound to the list the confirm
 * showed (`shown`: every derived account it listed, with its row's billing digest). Answers "changed" when the server
 * wrote nothing because that list changed since. Operator-only.
 */
export async function setRouterOwnerBilling(
  gw: OwnerBillingGateway,
  params: { connectionProfileId: string; shown: Array<{ profileId: string; digest: string }>; set: string[] },
): Promise<{ changed: boolean; set: string[]; failed: string[] }> {
  const res = await gw.request("providers.setRouterBilling", params);
  if (!res.ok) {
    const details = (res.error as { details?: { reason?: unknown } } | undefined)?.details;
    if (details?.reason === ROUTER_BILLING_CHANGED) return { changed: true, set: [], failed: [] };
    throw new Error(res.error?.message ?? "request failed");
  }
  const payload = (res.payload ?? {}) as { set?: unknown; failed?: unknown };
  const set = Array.isArray(payload.set) ? payload.set.filter((id): id is string => typeof id === "string") : [];
  const failed = Array.isArray(payload.failed)
    ? payload.failed.flatMap((entry) => {
        const id = (entry as { profileId?: unknown } | null)?.profileId;
        return typeof id === "string" ? [id] : [];
      })
    : [];
  return { changed: false, set, failed };
}
