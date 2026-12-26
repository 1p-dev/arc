import type { GatewayClient } from "./client";
import type { HarnessResetKeeps } from "./harnessPool";

/**
 * The reset of a harness's damaged settings (`harnesses.settings.reset`). It decides which accounts pay, so it sends
 * what the person confirmed and nothing worked out later, and the runtime refuses when that no longer holds.
 */

const RESET_METHOD = "harnesses.settings.reset";

export type HarnessSettingsReset = {
  harness: string;
  /** What the person was shown the reset keeps, as they confirmed it. */
  resetKeeps: HarnessResetKeeps;
  /** The pool that pays from now on, `default` spelled out; absent for a harness that uses no pool. */
  poolId?: string;
};

/** What the runtime did. `kept` can be more than was asked for, so messages follow it. */
export type HarnessSettingsResetAnswer = { poolId?: string; kept: HarnessResetKeeps };

/** The runtime answered and refused, so nothing changed. Any other failure leaves the outcome unknown. */
export class HarnessSettingsResetRefused extends Error {
  readonly code: string | undefined;
  constructor(message: string, code: string | undefined) {
    super(message);
    this.name = "HarnessSettingsResetRefused";
    this.code = code;
  }
}

export async function resetHarnessSettings(
  gw: Pick<GatewayClient, "request">,
  reset: HarnessSettingsReset,
): Promise<HarnessSettingsResetAnswer> {
  const res = await gw.request(RESET_METHOD, {
    harness: reset.harness,
    resetKeeps: reset.resetKeeps,
    ...(reset.poolId !== undefined ? { poolId: reset.poolId } : {}),
  });
  if (!res.ok) {
    throw new HarnessSettingsResetRefused(res.error?.message ?? "The reset was refused.", res.error?.details?.code);
  }
  const answer = res.payload as { poolId?: string; kept?: string } | undefined;
  return {
    ...(answer?.poolId ? { poolId: answer.poolId } : {}),
    kept: answer?.kept === "rest" ? "rest" : "nothing",
  };
}
