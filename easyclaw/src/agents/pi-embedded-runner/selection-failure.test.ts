import { describe, expect, it } from "vitest";
import type { FailoverReason } from "../../canon/reason-policy.js";
import { FailoverError } from "../failover-error.js";
import { classifySelectionFailure } from "./selection-failure.js";

/**
 * Ruling 27's selection-stage table. The wiring that consumes it is guarded by
 * `pi-embedded-runner.selection-stage.test.ts`; this pins the policy itself.
 */
describe("classifySelectionFailure (ruling 27)", () => {
  const failure = (reason: FailoverReason | undefined, profileId?: string) =>
    new FailoverError("selection failed", {
      reason: reason ?? "unknown",
      provider: "openai",
      profileId,
      ...(reason === undefined ? { reason: undefined as never } : {}),
    });

  it.each([
    "auth",
    "auth_permanent",
    "session_expired",
    "rate_limit",
    "billing",
    "format",
    "unknown",
  ])("an account-benching reason naming the selected account is account-scoped: %s", (reason) => {
    expect(
      classifySelectionFailure({
        error: failure(reason as FailoverReason, "openai:p1"),
        selectedProfileId: "openai:p1",
      }),
    ).toBe("account_scoped");
  });

  it.each(["overloaded", "timeout", "model_not_found", "context_too_small"])(
    "a reason the next account cannot help with propagates: %s",
    (reason) => {
      expect(
        classifySelectionFailure({
          error: failure(reason as FailoverReason, "openai:p1"),
          selectedProfileId: "openai:p1",
        }),
      ).toBe("propagate");
    },
  );

  it("propagates when the error names a DIFFERENT account, or none", () => {
    expect(
      classifySelectionFailure({
        error: failure("auth_permanent", "openai:p2"),
        selectedProfileId: "openai:p1",
      }),
    ).toBe("propagate");
    expect(
      classifySelectionFailure({
        error: failure("auth_permanent", undefined),
        selectedProfileId: "openai:p1",
      }),
    ).toBe("propagate");
  });

  it("propagates anything that is not a failover error", () => {
    expect(
      classifySelectionFailure({
        error: new Error("disk on fire"),
        selectedProfileId: "openai:p1",
      }),
    ).toBe("propagate");
    expect(classifySelectionFailure({ error: "nope", selectedProfileId: "openai:p1" })).toBe(
      "propagate",
    );
  });
});
