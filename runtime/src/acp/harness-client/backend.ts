/**
 * Arc's ACP client registered as the gateway's harness backend, `arc`. Core, so it is there from the start of a boot,
 * before any recovery or queued input reaches a harness session; acpx registered only once plugin services had
 * started, which is why a boot window for it exists (`acp/runtime/backend-startup.ts`).
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "../runtime/registry.js";
import { sweepStaleHarnessMcpFolders } from "./mcp-credential-sweep.js";
import { ARC_ACP_BACKEND_ID, ArcHarnessRuntime } from "./runtime.js";

const log = createSubsystemLogger("harness-client");

/**
 * Registers the backend; the returned function ends every harness session and adapter process it holds. The
 * credential folders a gateway that stopped without closing them left in the temp folder go now
 * (`mcp-credential-sweep.ts`).
 */
export function startArcHarnessBackend(runtime: ArcHarnessRuntime = new ArcHarnessRuntime()): () => Promise<void> {
  registerAcpRuntimeBackend({ id: ARC_ACP_BACKEND_ID, runtime });
  void sweepStaleHarnessMcpFolders().then((swept) => {
    if (swept > 0) {
      log.info(`evt=harness-mcp-folders-swept count=${swept}`);
    }
  });
  return async () => {
    unregisterAcpRuntimeBackend(ARC_ACP_BACKEND_ID);
    await runtime.stop();
  };
}
