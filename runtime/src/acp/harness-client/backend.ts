/**
 * Arc's ACP client registered as the gateway's harness backend, `arc`. Core, so it is there from the start of a boot,
 * before any recovery or queued input reaches a harness session; acpx registered only once plugin services had
 * started, which is why a boot window for it exists (`acp/runtime/backend-startup.ts`).
 */

import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "../runtime/registry.js";
import { ARC_ACP_BACKEND_ID, ArcHarnessRuntime } from "./runtime.js";

/** Registers the backend; the returned function ends every harness session and adapter process it holds. */
export function startArcHarnessBackend(runtime: ArcHarnessRuntime = new ArcHarnessRuntime()): () => Promise<void> {
  registerAcpRuntimeBackend({ id: ARC_ACP_BACKEND_ID, runtime });
  return async () => {
    unregisterAcpRuntimeBackend(ARC_ACP_BACKEND_ID);
    await runtime.stop();
  };
}
