/**
 * The chat whose "Add AI account" button opened the Add account window hears of it, and answers: a card's button and
 * the one at the top right of the welcome both end here, so nobody who connects comes back to a silent chat. What
 * happened is read from Arc's own note (`agents/providers/player-one-plan-news.ts`), never from the page.
 */
import { tellOwnAccountNews } from "../agents/providers/player-one-plan-news.js";
import type { PlayerOnePlanDeps, TrialOutcome } from "../agents/providers/player-one-plans.js";
import { deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";

/** Read by the assistant, and by the operator under the chat's folded line. */
export const OWN_ACCOUNT_CONNECTED_TEXT: Readonly<Record<TrialOutcome, string>> = {
  "trial-ended": "Own AI account connected in the Add account window. The free trial has ended.",
  "trial-goes-on":
    "Own AI account connected in the Add account window. Arc doesn't use it for chat by itself, so the free trial goes on.",
};

/** Start the assistant's next turn in `sessionKey` when an account was connected from it and it wasn't told yet. */
export async function startOwnAccountTurn(
  sessionKey: string,
  deps: { deliver?: typeof deliverSystemSessionInput; plans?: Partial<PlayerOnePlanDeps> } = {},
): Promise<void> {
  const deliver = deps.deliver ?? deliverSystemSessionInput;
  await tellOwnAccountNews(
    sessionKey,
    async (outcome) => {
      // Only queues the turn. "dropped" is the one answer that means the chat won't get it.
      const receipt = await deliver({
        sessionKey,
        idempotencyKey: `own-account-connected:${sessionKey}`,
        input: {
          kind: "system",
          type: "connection-status",
          text: OWN_ACCOUNT_CONNECTED_TEXT[outcome],
          severity: "info",
          // The chat's card puts " connected" after the name.
          data: { source: "onboarding", provider: "Your AI account is", status: "connected", outcome },
        },
        steerMode: "defer",
      });
      return receipt.status !== "dropped";
    },
    deps.plans,
  );
}
