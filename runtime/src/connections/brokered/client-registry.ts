import { withTimeout } from "../../infra/timeout.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import type {
  ConnectionClientAdapterId,
  ConnectionClientCapability,
  ConnectionClientRegistration,
} from "../../plugins/types.js";
import { isBrokeredAdapterId } from "./bundle.js";

const MAY_OFFER_TIMEOUT_MS = 5_000;

export const BROKERED_ADAPTER_LABELS: Readonly<Record<ConnectionClientAdapterId, string>> = {
  "google-workspace": "Google Workspace",
  "microsoft-365": "Microsoft 365",
  onedrive: "OneDrive",
  dropbox: "Dropbox",
};

export type BrokeredOfferStatus =
  | { available: false }
  | {
      available: true;
      offer: true;
      clientId: string;
      capabilities: readonly ConnectionClientCapability[];
    }
  | {
      available: true;
      offer: false;
      clientId: string;
      capabilities: readonly ConnectionClientCapability[];
      reason: string;
    };

/**
 * Resolves registered connection clients dynamically from the active plugin registry,
 * or from an explicit test override. Dynamic lookup is required because the connection
 * service initializes before operator extensions finish loading at gateway boot.
 */
export function resolveConnectionClients(
  override?: readonly ConnectionClientRegistration[],
): readonly ConnectionClientRegistration[] {
  if (override) {
    return override;
  }
  const registered = getActivePluginRegistry()?.connectionClients ?? [];
  return registered.filter((entry) => entry.operatorExtension === true).map((entry) => entry.client);
}

export function findConnectionClientById(
  clientId: string,
  override?: readonly ConnectionClientRegistration[],
): ConnectionClientRegistration | undefined {
  const normalized = clientId.trim().toLowerCase();
  return resolveConnectionClients(override).find((client) => client.id === normalized);
}

export function findConnectionClientForAdapter(
  adapter: string,
  override?: readonly ConnectionClientRegistration[],
): ConnectionClientRegistration | undefined {
  if (!isBrokeredAdapterId(adapter)) {
    return undefined;
  }
  return resolveConnectionClients(override).find(
    (client) => client.adapters.includes(adapter) && (client.capabilities[adapter]?.length ?? 0) > 0,
  );
}

export async function evaluateBrokeredOffer(input: {
  adapter: string;
  projectId?: string;
  clients?: readonly ConnectionClientRegistration[];
  logger?: { warn(message: string): void };
}): Promise<BrokeredOfferStatus> {
  if (!isBrokeredAdapterId(input.adapter)) {
    return { available: false };
  }
  const client = findConnectionClientForAdapter(input.adapter, input.clients);
  if (!client) {
    return { available: false };
  }
  const capabilities = client.capabilities[input.adapter] ?? [];
  if (capabilities.length === 0) {
    return { available: false };
  }
  const controller = new AbortController();
  try {
    const decision = await withTimeout(
      Promise.resolve(
        client.mayOffer({
          adapter: input.adapter,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          signal: controller.signal,
        }),
      ),
      MAY_OFFER_TIMEOUT_MS,
      () => {
        controller.abort();
        return new Error("may_offer_timeout");
      },
    );
    if (decision && decision.offer === true) {
      return {
        available: true,
        offer: true,
        clientId: client.id,
        capabilities: [...capabilities],
      };
    }
    const reason =
      decision && decision.offer === false && typeof decision.reason === "string" && decision.reason.trim()
        ? decision.reason.trim()
        : "One-click sign-in is not currently available. You can still connect using your own app.";
    return {
      available: true,
      offer: false,
      clientId: client.id,
      capabilities: [...capabilities],
      reason,
    };
  } catch {
    input.logger?.warn(`[connections:brokered] mayOffer failed for adapter=${input.adapter} client=${client.id}`);
    return {
      available: true,
      offer: false,
      clientId: client.id,
      capabilities: [...capabilities],
      reason: "One-click sign-in is temporarily unavailable. You can still connect using your own app.",
    };
  }
}
