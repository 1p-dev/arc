import { isVirtualAccountProfileId } from "../canon/machine-sign-in.js";
import { curatedFastMode } from "../catalog/curated-models.js";
import { FAST_MODE_COST_LINES, FAST_MODE_HARNESS_TEXT, FAST_MODE_ON_TEXT } from "../config/sessions/chat-fast-mode.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { accountKindOfProfile, billingPhraseOfAccount, storedAccountIdsOf } from "./model-billing.js";
import { normalizeProviderId } from "./provider-id.js";

/**
 * The providers whose fast mode rate is known (`catalog/models/<id>.jsonc`). Another provider's row can take over its
 * maker's fast mode (Player One Provider's do), but not what the maker charges for it.
 */
const KNOWN_RATE_PROVIDERS = new Set(["openai", "openai-codex", "anthropic"]);

/**
 * The answer to turning fast mode on in a chat, with what it costs. It names a price only when all of the provider's
 * accounts are its own and of one kind, the rule the model picker goes by too. Anything else can cost more: a
 * router's account, accounts of both kinds, a plan that bills past its allowance. On a Claude plan, and in a chat on
 * a coding harness, it has no effect: the switch is then left as it was, since the answer names no price.
 */
export function fastModeOnAnswer(params: {
  provider: string;
  model: string;
  sessionEntry?: Pick<SessionEntry, "acp">;
}): { text: string; hasEffect: boolean } {
  if (params.sessionEntry?.acp) {
    return { text: FAST_MODE_HARNESS_TEXT, hasEffect: false };
  }
  const { model } = params;
  const provider = normalizeProviderId(params.provider);
  const accounts = storedAccountIdsOf(provider);
  const kinds = new Set(
    accounts.map((id) => (isVirtualAccountProfileId(id) ? undefined : accountKindOfProfile(provider, id, model))),
  );
  const kind = kinds.size === 1 ? [...kinds][0] : undefined;
  if (provider === "anthropic" && kind === "subscription") {
    return { text: FAST_MODE_COST_LINES.claudePlan, hasEffect: false };
  }
  const priced =
    KNOWN_RATE_PROVIDERS.has(provider) &&
    curatedFastMode(provider, model) !== undefined &&
    !accounts.some((id) => billingPhraseOfAccount(provider, id, model) === "plan_can_cost_extra");
  const cost =
    priced && kind === "api"
      ? FAST_MODE_COST_LINES.apiKey
      : priced && kind === "subscription"
        ? FAST_MODE_COST_LINES.plan
        : FAST_MODE_COST_LINES.unknown;
  return { text: `${FAST_MODE_ON_TEXT} ${cost}`, hasEffect: true };
}
