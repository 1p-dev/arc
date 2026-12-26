import { fillLimitResetCall } from "player-one/plugin-sdk/provider-usage";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearProviderLimitResetsForTests,
  registerProviderLimitResets,
} from "../../src/infra/provider-usage.limit-reset-support.js";
import { codexLimitResets } from "./limit-resets.js";

afterEach(() => clearProviderLimitResetsForTests());

describe("using a ChatGPT account's limit reset", () => {
  it("sends the credit and the attempt, with the account's workspace", () => {
    registerProviderLimitResets("openai-codex", codexLimitResets);
    const sent = fillLimitResetCall("openai-codex", codexLimitResets.use!.call, {
      ids: { resetId: "credit-1", attemptId: "attempt-1" },
      accountId: "acct-1",
    });
    expect(sent).toMatchObject({
      method: "POST",
      url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
      headers: { "ChatGPT-Account-Id": "acct-1" },
    });
    expect(JSON.parse(sent.body ?? "")).toEqual({ redeem_request_id: "attempt-1", credit_id: "credit-1" });
  });

  it.each([
    ["reset", "used"],
    ["already_redeemed", "already_used"],
    ["nothing_to_reset", "nothing_to_reset"],
    ["no_credit", "none_left"],
    ["something_new", "unknown"],
  ])("reads the answer %s as %s", (code, outcome) => {
    expect(codexLimitResets.use?.outcome({ status: 200, body: { code } })).toBe(outcome);
  });
});
