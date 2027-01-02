import { describe, expect, it } from "vitest";
import { classifyFailoverReason, classifyFailoverReasonFromHttpStatus, isModelNotFoundErrorMessage } from "./errors.js";

/**
 * A provider's bare `Not Found` is a MODEL verdict, not an unreadable error.
 *
 * Live evidence (old tracker #686), from a log:
 *
 *   [model-fallback/decision] decision=candidate_failed
 *     requested=anthropic/claude-opus-5 candidate=anthropic/claude-opus-5
 *     reason=overloaded next=openai-codex/gpt-5.6-terra
 *   [agent/embedded] embedded agent attempt failed: ...
 *     provider=openai-codex/gpt-5.6-terra turns=1 tools=0 durationMs=91
 *     error=Not Found rawError=Not Found
 *   [chat-lifecycle] run error: ...
 *
 * The account does not have that Codex model, and the provider says so with the
 * HTTP reason phrase and nothing else. Every rung of
 * `isModelNotFoundErrorMessage` wants the body to RE-STATE the verdict in words
 * ("unknown model", "model not found", a `404` numeral next to not-found text),
 * so a body that is only the phrase matches none of them -- and the 404 arm of
 * `classifyFailoverReasonFromHttpStatus` consults that same predicate before it
 * will answer, so even a known 404 status fell through to `null`.
 *
 * `null` becomes `unknown` at the walk, and `unknown` carries
 * `benchesProfile: true` in the canon reason policy. So a per-MODEL 404 benched
 * the whole Codex ACCOUNT, exactly the fault the xAI region-403 fix corrected
 * on 2026-07-10 one status code over: a model-scoped refusal read as an
 * account-scoped one. It also meant `markRouteModelUnavailable` never ran, so
 * the entry was never quarantined and every later turn walked the same dead
 * chain.
 *
 * The controls are the other half of the taxonomy: "not found" inside a wider
 * sentence keeps whatever class that sentence already had, and a body that
 * names no model at all is still not a model-naming body.
 */

describe("a bare HTTP not-found phrase is model_not_found", () => {
  it("classifies the live Codex body, from the text and from the status", () => {
    expect(classifyFailoverReason("Not Found")).toBe("model_not_found");
    expect(classifyFailoverReasonFromHttpStatus(404, "Not Found")).toBe("model_not_found");
  });

  it("classifies a 404 whose body says nothing readable at all", () => {
    // The status alone is the verdict: 404 on a completion request means the
    // provider does not have this model for this account, whatever the body.
    expect(classifyFailoverReasonFromHttpStatus(404, "")).toBe("model_not_found");
    expect(classifyFailoverReasonFromHttpStatus(404, undefined)).toBe("model_not_found");
    expect(classifyFailoverReasonFromHttpStatus(404, "<html>404</html>")).toBe("model_not_found");
  });

  it("classifies the phrase however the provider spells and decorates it", () => {
    for (const raw of ["not found", "NOT FOUND", "  Not Found  ", "404 Not Found", "HTTP 404: Not Found"]) {
      expect(classifyFailoverReason(raw), raw).toBe("model_not_found");
    }
  });

  it("still classifies the bodies that name a model, so the existing rungs are untouched", () => {
    expect(isModelNotFoundErrorMessage("The model `gpt-5.6-terra` does not exist")).toBe(true);
    expect(classifyFailoverReason("Unknown model: gpt-5.6-terra")).toBe("model_not_found");
    expect(classifyFailoverReasonFromHttpStatus(404, "model not found: gpt-5.6-sol")).toBe("model_not_found");
  });

  describe("controls: a wider sentence keeps the class it already had", () => {
    it("a session not-found is still a session expiry, not a missing model", () => {
      expect(classifyFailoverReason("Session not found")).toBe("session_expired");
      expect(classifyFailoverReason("conversation not found")).toBe("session_expired");
    });

    it("provider 404 thread and CLI session-lookup phrases stay out of session_expired", () => {
      expect(classifyFailoverReason("404 thread not found")).toBe("model_not_found");
      expect(classifyFailoverReason("Error: No conversation found with session ID: sid-1")).toBeNull();
      expect(classifyFailoverReason("Error: no rollout found for thread id tid-1")).toBeNull();
      expect(classifyFailoverReason("404 no recorded session found")).toBeNull();
    });

    it("the runner's own no-account sentence is still a provider verdict", () => {
      expect(
        classifyFailoverReason("No available auth profile for openai-codex (all in cooldown or unavailable)"),
      ).toBe("no_usable_account");
    });

    it("a rate limit is still a rate limit and an overload still an overload", () => {
      expect(classifyFailoverReason("429 Too Many Requests")).toBe("rate_limit");
      expect(
        classifyFailoverReason('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'),
      ).toBe("overloaded");
    });

    it("the bare phrase does not make a body model-NAMING", () => {
      // `isModelNotFoundErrorMessage` answers "does this body name a model that
      // is missing". A bare phrase does not, and the 401/403 arms consult it to
      // decide whether a credential refusal is really model-scoped: widening it
      // there would turn an auth refusal with an unreadable body into a routing
      // fault. The status arm carries the 404 verdict instead.
      expect(isModelNotFoundErrorMessage("Not Found")).toBe(false);
      expect(classifyFailoverReasonFromHttpStatus(403, "Not Found")).toBe("auth");
    });
  });
});
