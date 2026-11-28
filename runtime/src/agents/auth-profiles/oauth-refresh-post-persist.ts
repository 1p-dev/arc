import { resolveProviderCliProjectionHarnessForProviderWithPlugin } from "../../plugins/provider-runtime.runtime.js";
import { log } from "./constants.js";
import type { AuthProfileStore } from "./types.js";

/** Run provider projections only after an authoritative refresh CAS is durable. */
export async function applyOAuthRefreshPostPersistSideEffects(params: {
  provider: string;
  profileId: string;
  store: AuthProfileStore;
}): Promise<void> {
  let harness: string | undefined;
  try {
    harness = await resolveProviderCliProjectionHarnessForProviderWithPlugin({ provider: params.provider });
    if (harness) {
      const { provisionCliFromCanonical } = await import("../claude-cli-provision.js");
      await provisionCliFromCanonical(harness, { store: params.store, onlyIfProfileId: params.profileId });
    }
  } catch (error) {
    log.warn(`${harness ?? params.provider} CLI reprojection failed after OAuth refresh`, { error });
  }

  // The runtime run loop handles SIGUSR2 as a model/provider cache flush. In a
  // process with no handler (a CLI invocation, a test worker) the signal's
  // default action terminates the process, so only send it where it is heard.
  if (process.listenerCount("SIGUSR2") === 0) {
    return;
  }
  try {
    process.kill(process.pid, "SIGUSR2");
  } catch (error) {
    log.warn("failed to signal provider cache refresh after OAuth rotation", { error });
  }
}
