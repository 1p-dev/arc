import {
  limitResetOutcomeReader,
  type ProviderLimitResetCall,
  type ProviderLimitResetOutcome,
  type ProviderLimitResetSupport,
} from "player-one/plugin-sdk/provider-usage";

const USE: ProviderLimitResetCall = {
  method: "POST",
  url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
  headers: () => ({ "User-Agent": "CodexBar", Accept: "application/json", "Content-Type": "application/json" }),
  accountHeader: "ChatGPT-Account-Id",
  body: { redeem_request_id: "{attemptId}", credit_id: "{resetId}" },
};

/** How one of a ChatGPT account's limit resets is used, as Codex's own `/usage` does. Its usage read lists them. */
export const codexLimitResets: ProviderLimitResetSupport = {
  calls: [USE],
  use: {
    call: USE,
    outcome: limitResetOutcomeReader(
      "code",
      new Map<unknown, ProviderLimitResetOutcome>([
        ["reset", "used"],
        ["already_redeemed", "already_used"],
        ["nothing_to_reset", "nothing_to_reset"],
        ["no_credit", "none_left"],
      ]),
    ),
  },
};
