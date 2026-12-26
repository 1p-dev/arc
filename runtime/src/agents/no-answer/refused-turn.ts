/**
 * The card of a turn that ends on its first refusal, with no other account and no other model to ask: the same card the
 * model walk gives when it has asked them all, so the first message reads as the next ones do.
 */

import type { FailoverReason } from "../../canon/reason-policy.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  presentTerminalModelFailure,
  type TerminalModelFailurePresentation,
  withNoAnswer,
} from "../model-fallback-failure.js";
import type { FallbackAttempt } from "../model-fallback.types.js";
import { modelCarriesTurn } from "./carries.js";
import { describeNoAnswer } from "./index.js";
import { turnMayHaveActed } from "./turn-acted.js";

/**
 * The card, and the turn's plain text when it answers the owner's own message. A scheduled job's text can be delivered to
 * a contact or a group, and a teammate's goes to its sender, so theirs names no account.
 */
export type RefusedTurn = { text?: string; card: TerminalModelFailurePresentation };

export function describeRefusedTurn(params: {
  cfg: PlayerOneConfig | undefined;
  store: AuthProfileStore;
  poolId?: string;
  provider: string;
  model: string;
  error: string;
  reason?: FailoverReason;
  profileId?: string;
  requiresImageInput: boolean;
  requiresTools: boolean;
  context: TurnUseContext;
  sandboxed: boolean;
  runId: string;
  ownMessage: boolean;
}): RefusedTurn | undefined {
  const { cfg, store, poolId, provider, model, error, reason, profileId, requiresImageInput, requiresTools } = params;
  const stats = profileId ? store.usageStats?.[profileId] : undefined;
  const limited = (stats?.usageCooldownUntil ?? 0) > Date.now();
  const attempts: FallbackAttempt[] = [
    {
      provider,
      model,
      error,
      dispatched: true,
      ...(reason ? { reason } : {}),
      // A limit the refusal has just recorded is no passing throttle, whatever its text says.
      ...(limited ? { cooldownReason: stats?.usageCooldownReason ?? "usage_cooldown" } : {}),
    },
  ];
  const noAnswer = describeNoAnswer({
    cfg,
    store,
    ...(poolId ? { poolId } : {}),
    asked: { provider, model },
    attempts,
    ...(profileId ? { failedProfileId: profileId, chatProfileId: profileId } : {}),
    carries: (ref) => modelCarriesTurn(ref, { requiresImageInput, requiresTools }),
    context: params.context,
    sandboxed: params.sandboxed,
    mayHaveActed: turnMayHaveActed(params.runId, true),
    ownMessage: params.ownMessage,
  });
  if (!noAnswer?.words) {
    return undefined;
  }
  const base = presentTerminalModelFailure({
    attempts,
    requestedRef: `${provider}/${model}`,
    fallbackConfigured: false,
  });
  if (!params.ownMessage) {
    // The entry's words reach the agent too. The accounts stand in the card's data, which only the web app draws.
    return { card: { ...base, noAnswer: noAnswer.card } };
  }
  const card = withNoAnswer(base, noAnswer);
  return { card, text: `⚠️ ${card.title}. ${card.message}` };
}
