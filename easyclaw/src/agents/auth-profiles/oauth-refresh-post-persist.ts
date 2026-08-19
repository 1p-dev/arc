import { log } from "./constants.js";
import type { AuthProfileStore } from "./types.js";

const HARNESS_FOR_PROVIDER: Partial<Record<string, "claude" | "codex">> = {
  anthropic: "claude",
  "openai-codex": "codex",
};

/** Run provider projections only after an authoritative refresh CAS is durable. */
export async function applyOAuthRefreshPostPersistSideEffects(params: {
  provider: string;
  profileId: string;
  store: AuthProfileStore;
}): Promise<void> {
  const harness = HARNESS_FOR_PROVIDER[params.provider];
  if (harness) {
    try {
      const { provisionCliFromCanonical } = await import("../claude-cli-provision.js");
      await provisionCliFromCanonical(harness, {
        store: params.store,
        onlyIfProfileId: params.profileId,
      });
    } catch (error) {
      log.warn(`${harness} CLI reprojection failed after OAuth refresh`, { error });
    }
  }

  try {
    process.kill(process.pid, "SIGUSR2");
  } catch (error) {
    log.warn("failed to signal provider cache refresh after OAuth rotation", { error });
  }
}
