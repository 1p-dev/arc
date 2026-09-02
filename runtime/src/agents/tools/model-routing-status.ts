import { withLoopbackGateway } from "../../gateway/loopback/client.js";

export type RoutingUnavailableReason =
  | "not_in_catalog"
  | "model_not_found"
  | "operator_ignored";

export type RoutingUnavailableModel = {
  modelKey: string;
  reason: RoutingUnavailableReason;
};

export type AutomaticRoutingStatus =
  | { status: "eligible" }
  | {
      status: "skipped";
      reason: RoutingUnavailableReason;
      manualSelectionAvailable: boolean;
    };

export function modelRoutingKey(provider: string, model: string): string {
  const providerId = provider.trim();
  const modelId = model.trim();
  return modelId.toLowerCase().startsWith(`${providerId.toLowerCase()}/`)
    ? modelId
    : `${providerId}/${modelId}`;
}

export function indexRoutingUnavailable(
  rows: RoutingUnavailableModel[],
): ReadonlyMap<string, RoutingUnavailableReason> {
  return new Map(rows.map((row) => [row.modelKey.toLowerCase(), row.reason]));
}

export function findRoutingUnavailable(
  rows: RoutingUnavailableModel[],
  provider: string | null,
  model: string | null,
): RoutingUnavailableModel | undefined {
  if (!provider || !model) return undefined;
  const key = modelRoutingKey(provider, model).toLowerCase();
  return rows.find((row) => row.modelKey.toLowerCase() === key);
}

export function automaticRoutingStatus(
  reason?: RoutingUnavailableReason,
): AutomaticRoutingStatus {
  return reason
    ? {
        status: "skipped",
        reason,
        manualSelectionAvailable: reason !== "not_in_catalog",
      }
    : { status: "eligible" };
}

export async function readRoutingUnavailableModels(): Promise<RoutingUnavailableModel[]> {
  return withLoopbackGateway(async (client) => {
    const payload = await client.request<{ unavailable?: RoutingUnavailableModel[] }>(
      "routing.get",
      {},
    );
    return Array.isArray(payload?.unavailable) ? payload.unavailable : [];
  });
}
