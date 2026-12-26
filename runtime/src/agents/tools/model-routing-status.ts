import { embeddingCatalogueProvider } from "../../embeddings/catalogue.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";

export type RoutingUnavailableReason = "not_in_catalog" | "model_not_found" | "operator_ignored";

export type RoutingUnavailableModel = {
  modelKey: string;
  reason: RoutingUnavailableReason;
};

export type AutomaticRoutingStatus =
  | { status: "eligible" }
  | {
      status: "skipped";
      reason: RoutingUnavailableReason;
      /** Whether it can be picked for one of Arc's own chats: neither an ignored model nor one the catalogue lacks can. */
      manualSelectionAvailable: boolean;
    };

export function modelRoutingKey(provider: string, model: string): string {
  const providerId = provider.trim();
  const modelId = model.trim();
  return modelId.toLowerCase().startsWith(`${providerId.toLowerCase()}/`) ? modelId : `${providerId}/${modelId}`;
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
  if (!provider || !model) {
    return undefined;
  }
  const key = modelRoutingKey(provider, model).toLowerCase();
  return rows.find((row) => row.modelKey.toLowerCase() === key);
}

/**
 * Whether `requested` names the row's model: its bare id, or `provider/model`. The embedding list spells a provider as
 * its adapter does (`gemini/...`), and a flag is kept under the catalogue's id (`google/...`): either names it.
 */
export function namesUnavailableModel(row: RoutingUnavailableModel, requested: string): boolean {
  const needle = requested.trim().toLowerCase();
  const ref = row.modelKey.toLowerCase();
  const slash = needle.indexOf("/");
  if (slash < 0) {
    return ref.slice(ref.indexOf("/") + 1) === needle;
  }
  return ref === needle || ref === `${embeddingCatalogueProvider(needle.slice(0, slash))}${needle.slice(slash)}`;
}

export function automaticRoutingStatus(reason?: RoutingUnavailableReason): AutomaticRoutingStatus {
  return reason
    ? {
        status: "skipped",
        reason,
        manualSelectionAvailable: reason === "model_not_found",
      }
    : { status: "eligible" };
}

export async function readRoutingUnavailableModels(): Promise<RoutingUnavailableModel[]> {
  return withLoopbackGateway(async (client) => {
    const payload = await client.request<{ unavailable?: RoutingUnavailableModel[] }>("routing.get", {});
    return Array.isArray(payload?.unavailable) ? payload.unavailable : [];
  });
}
