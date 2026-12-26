import type { PlayerOneConfig } from "../config/config.js";
import { type JudgeServiceDeps, productionDeps } from "./service.js";

/**
 * Why no decision model answers this turn, when one is connected and its
 * account is refused for the turn: the seam's sentence, worded for whoever the
 * turn answers. Undefined when none is connected, or for any other reason.
 */
export function judgementTurnRefusal(
  params: { cfg?: PlayerOneConfig; agentDir?: string; poolId?: string },
  deps: Pick<JudgeServiceDeps, "chain" | "isConnected" | "isSwitchedOff" | "account"> = productionDeps(params),
): string | undefined {
  for (const provider of new Set(deps.chain().map((ref) => ref.slice(0, ref.indexOf("/"))))) {
    if (!deps.isConnected(provider) || deps.isSwitchedOff(provider)) {
      continue;
    }
    const account = deps.account?.(provider);
    if (account && !account.usable && account.reason === "accounts-refused-for-turn") {
      return account.message;
    }
  }
  return undefined;
}
