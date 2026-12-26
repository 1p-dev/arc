import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import {
  classifyFailoverReason,
  classifyFailoverReasonFromHttpStatus,
  formatAssistantErrorText,
  isModelNotFoundErrorMessage,
} from "./errors.js";
import { isModelUnavailableOnAccountErrorMessage } from "./failover-matches.js";

/**
 * A ChatGPT-subscription account that does not carry a model refuses it BY
 * NAME, and that is an ACCOUNT verdict about one model -- not a missing model,
 * and not a bad credential.
 *
 * Live evidence (old tracker #732, arc.example.com 0.3.230, chat
 * agent:main:aa:feaa586b, 2026-09-14 19:12-20:21Z), verbatim:
 *
 *   The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT
 *   account.
 *
 * No failover pattern matched it, so the reason was `unknown`; `unknown` is not
 * rotation-worthy, so the walk never asked the tenant's two OTHER ChatGPT
 * subscription accounts -- at least one of which has the model -- and the model
 * chain never engaged either. Support for these models is plan-gated and rolled
 * out per account, so the verdict is true of THIS account and no other, which
 * is why `model_not_found` (a model-property verdict that leaves the provider)
 * and a profile bench are both wrong.
 */

const CODEX_REFUSAL = "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.";

describe("an account-scoped model refusal is model_unavailable_on_account", () => {
  it("classifies the live ChatGPT-subscription refusal from the text", () => {
    expect(isModelUnavailableOnAccountErrorMessage(CODEX_REFUSAL)).toBe(true);
    expect(classifyFailoverReason(CODEX_REFUSAL)).toBe("model_unavailable_on_account");
  });

  it("classifies it whatever status the surface hangs it on", () => {
    // The chatgpt.com backend has answered this body under 400 (which would
    // otherwise be `format`, benching the account) and under 403 (`auth`,
    // which would spend an OAuth refresh on a credential that is fine). The
    // body states the verdict, so the body wins -- the same body-before-status
    // rule the 429 and 400/422 billing arms already follow.
    for (const status of [400, 403, 404, 422]) {
      expect(classifyFailoverReasonFromHttpStatus(status, CODEX_REFUSAL), `status ${status}`).toBe(
        "model_unavailable_on_account",
      );
    }
  });

  it("classifies the plan-gated wordings OpenAI uses for the same refusal", () => {
    for (const raw of [
      "The 'gpt-6-astra' model is not available on your current plan.",
      "The model gpt-6-astra is not included in your subscription.",
      "This model is not available with your ChatGPT Plus plan.",
      "Your ChatGPT plan does not include the gpt-6-astra model.",
      "Your account does not have access to the gpt-6-astra model.",
    ]) {
      expect(classifyFailoverReason(raw), raw).toBe("model_unavailable_on_account");
    }
  });

  describe("a 403 permission_error", () => {
    const refused = (message: string) =>
      `403 {"type":"error","error":{"type":"permission_error","message":"${message}"},"request_id":"req_011CSHoEeqs5C35K2UUqR7Fy"}`;

    it.each([
      "Your account does not have permission to use this model.",
      "You may not use model claude-opus-5-6.",
      "claude-opus-5-6 is limited to selected customers.",
      "Access to the requested model is limited.",
    ])("that names a model refuses that model alone: %s", (message) => {
      expect(classifyFailoverReason(refused(message))).toBe("model_unavailable_on_account");
      expect(classifyFailoverReasonFromHttpStatus(403, refused(message))).toBe("model_unavailable_on_account");
    });

    it.each([
      "OAuth authentication is currently not allowed for this organization.",
      "Your API key does not have permission to use the specified resource.",
      "Your key lacks access.",
      "This authentication token has been revoked, so this model can't be used.",
    ])("about the whole key or organisation is still the account's: %s", (message) => {
      expect(classifyFailoverReason(refused(message))).toBe("auth_permanent");
      expect(classifyFailoverReasonFromHttpStatus(403, refused(message))).toBe("auth_permanent");
    });
  });

  it("tells a chat reader what happened without ever saying Codex", () => {
    const text = formatAssistantErrorText(
      { stopReason: "error", errorMessage: CODEX_REFUSAL } as Parameters<typeof formatAssistantErrorText>[0],
      { provider: "openai-codex", model: "gpt-6-astra" },
    );
    expect(text).toContain("ChatGPT subscription");
    expect(text).toContain("gpt-6-astra");
    expect(text?.toLowerCase()).not.toContain("codex");
  });

  describe("controls: the neighbouring verdicts keep their own class", () => {
    it("a missing model is still a missing model, on every rung that had it", () => {
      expect(isModelNotFoundErrorMessage("The model `gpt-6-astra` does not exist")).toBe(true);
      expect(classifyFailoverReason("Unknown model: gpt-6-astra")).toBe("model_not_found");
      expect(classifyFailoverReason("Not Found")).toBe("model_not_found");
      expect(classifyFailoverReasonFromHttpStatus(404, "Not Found")).toBe("model_not_found");
    });

    it("a region gate is still model-scoped, not account-scoped", () => {
      expect(classifyFailoverReason('403 "The model grok-4.5 is not available in your region."')).toBe(
        "model_not_found",
      );
    });

    it("an entitlement refusal about CREDIT is still billing", () => {
      expect(
        classifyFailoverReason("You have run out of credits or need a Grok subscription. Add credits at ..."),
      ).toBe("billing");
    });

    it("a bare credential rejection is still auth", () => {
      expect(classifyFailoverReason("401 Unauthorized")).toBe("auth");
      expect(classifyFailoverReasonFromHttpStatus(403, "Forbidden")).toBe("auth");
    });

    it("a plain malformed request is still a format error", () => {
      expect(classifyFailoverReasonFromHttpStatus(400, "string should match pattern")).toBe("format");
    });

    it("does not read ordinary prose about plans as a refusal", () => {
      expect(isModelUnavailableOnAccountErrorMessage("Your plan includes this model.")).toBe(false);
      expect(isModelUnavailableOnAccountErrorMessage("")).toBe(false);
    });
  });
});

/**
 * Anthropic's refusal of a model newer than the client, as a live install met it. It is a 400,
 * which would otherwise be `format` and rest the whole account over one model.
 */
describe("a client-version refusal is a refusal of the model", () => {
  const refusal =
    "Claude Code 2.1.75 does not support this model; version 2.1.251 or newer is required. Run 'claude update' to update.";
  const raw = `400 {"type":"error","error":{"type":"invalid_request_error","message":"${refusal}"}}`;

  it("classifies it from the text and over the 400 it comes with", () => {
    expect(classifyFailoverReason(raw)).toBe("model_not_found");
    expect(classifyFailoverReasonFromHttpStatus(400, refusal)).toBe("model_not_found");
  });

  it("leaves an ordinary invalid request a format error", () => {
    expect(classifyFailoverReasonFromHttpStatus(400, "max_tokens: 1 is less than the minimum")).toBe("format");
    expect(classifyFailoverReasonFromHttpStatus(400, "tools: this model does not support this tool version")).toBe(
      "format",
    );
  });

  it("tells the reader their connection lacks the model, not to update a client they don't run", () => {
    const { provider, id, row } = realCatalogue.recommended("anthropic");
    const text = formatAssistantErrorText(
      { stopReason: "error", errorMessage: raw } as Parameters<typeof formatAssistantErrorText>[0],
      { provider, model: id },
    );
    expect(text).toBe(
      `Your Claude connection doesn't offer ${row.name} yet. Choose another model under Admin → Routing & Models.`,
    );
  });
});
