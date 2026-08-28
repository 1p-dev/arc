import { withLoopbackGateway } from "openclaw/plugin-sdk/easy-gateway";
import {
  applyDevFakeRoutingMutations,
  type DevFakeRoutingTable,
} from "./routing-table.js";

type Logger = { info: (message: string) => void; warn: (message: string) => void };

const MAX_ROUTING_ATTEMPTS = 6;
const ROUTING_RETRY_MS = 1_000;

/** Reconcile fixture-owned per-agent rules through the gateway's routing RPC. */
export async function reconcileDevFakeRouting(enabled: boolean, logger: Logger): Promise<void> {
  for (let attempt = 1; attempt <= MAX_ROUTING_ATTEMPTS; attempt += 1) {
    try {
      const changed = await withLoopbackGateway(async (client) => {
        const payload = await client.request<{ table?: DevFakeRoutingTable }>("routing.get", {});
        const result = applyDevFakeRoutingMutations(payload?.table ?? {}, enabled);
        if (result.changed) {
          await client.request("routing.set", { table: result.table });
        }
        return result.changed;
      });
      if (changed) {
        logger.info(
          enabled
            ? "[dev-fake] pinned fake agents in the model router"
            : "[dev-fake] removed fake-agent model routes",
        );
      }
      return;
    } catch (error) {
      if (attempt === MAX_ROUTING_ATTEMPTS) {
        logger.warn(
          `[dev-fake] model-route reconcile failed after ${attempt} attempts: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, ROUTING_RETRY_MS));
    }
  }
}
