import { describe, expect, it } from "vitest";
import {
  describeModelRefusalForHttp,
  isModelRefusedError,
  ModelRefusedError,
} from "./model-refused-error.js";

/**
 * #533: a refused model is the CALLER's error. The status is the part with
 * teeth -- a well-behaved OpenAI client retries 5xx with backoff and does not
 * retry 4xx, so answering 500 turned a typo into a retry storm.
 */

function refusal(refusalKind: ConstructorParameters<typeof ModelRefusedError>[0]["refusal"]) {
  return new ModelRefusedError({
    message: `Model override "anthropic/nope" is not allowed for agent "main".`,
    refusal: refusalKind,
    requestedModel: "anthropic/nope",
    agentId: "main",
  });
}

describe("describeModelRefusalForHttp", () => {
  it("reports an unknown model as 404 model_not_found", () => {
    const shape = describeModelRefusalForHttp(refusal("not_in_catalog"));
    expect(shape.status).toBe(404);
    expect(shape.code).toBe("model_not_found");
  });

  it("reports a real but closed model as 403 model_not_available, not as a typo", () => {
    // The caller's next move differs: 404 says check your spelling, 403 says
    // the spelling was fine and something else is in the way. Collapsing them
    // sends an integrator hunting a typo that does not exist.
    for (const kind of ["not_allowed", "provider_switched_off", "model_ignored"] as const) {
      const shape = describeModelRefusalForHttp(refusal(kind));
      expect(shape.status, kind).toBe(403);
      expect(shape.code, kind).toBe("model_not_available");
    }
  });

  it("never answers 5xx, whatever the reason", () => {
    for (const kind of [
      "not_in_catalog",
      "not_allowed",
      "provider_switched_off",
      "model_ignored",
    ] as const) {
      expect(describeModelRefusalForHttp(refusal(kind)).status, kind).toBeLessThan(500);
    }
  });

  it("says what was wrong and what to do, not just a code", () => {
    const notFound = describeModelRefusalForHttp(refusal("not_in_catalog"));
    expect(notFound.message).toContain("anthropic/nope");
    expect(notFound.message).toContain("agent:<id>");

    // #571. The route this names now exists on this surface, so the message and
    // `gateway/openai-models-http.ts` are one fact in two places. It named it
    // once when it did NOT exist (#567), which is why the pairing is asserted
    // rather than assumed: a client that follows this sentence must arrive
    // somewhere real.
    expect(notFound.message).toContain("`GET /v1/models`");

    const closed = describeModelRefusalForHttp(refusal("not_allowed"));
    // Keeps the refusal's own sentence, then adds the remedy.
    expect(closed.message).toContain("is not allowed for agent");
    expect(closed.message).toContain("retrying");
    expect(closed.message).toContain("`GET /v1/models`");
    expect(closed.message).toContain("`main`");
  });

  it("recognizes its own errors and nothing else", () => {
    expect(isModelRefusedError(refusal("not_allowed"))).toBe(true);
    for (const other of [new Error("boom"), undefined, null, "not_in_catalog", {}]) {
      expect(isModelRefusedError(other)).toBe(false);
    }
  });
});
