import { withLoopbackGateway } from "../gateway/loopback/client.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { applyDevFakeRoutingMutations, type DevFakeRoutingTable } from "./routing-table.js";

type Logger = { info: (message: string) => void; warn: (message: string) => void };

const MAX_ROUTING_ATTEMPTS = 6;
const ROUTING_RETRY_MS = 1_000;

/**
 * Reconcile fixture-owned per-agent rules through the runtime's routing RPC.
 *
 * `signal` is the gateway's close (`gateway/boot-jobs.ts`), checked between
 * attempts. Without it a reconcile still retrying when its gateway closed went
 * on for up to five seconds, against whichever gateway listened next.
 */
export async function reconcileDevFakeRouting(enabled: boolean, logger: Logger, signal?: AbortSignal): Promise<void> {
  for (let attempt = 1; attempt <= MAX_ROUTING_ATTEMPTS; attempt += 1) {
    signal?.throwIfAborted();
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
          enabled ? "[dev-fake] pinned fake agents in the model router" : "[dev-fake] removed fake-agent model routes",
        );
      }
      return;
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      if (attempt === MAX_ROUTING_ATTEMPTS) {
        logger.warn(
          `[dev-fake] model-route reconcile failed after ${attempt} attempts: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      await sleepWithAbort(ROUTING_RETRY_MS, signal);
    }
  }
}
