import { describe, expect, it } from "vitest";
import { A2A_TWO_INSTANCE_TEST_ENV, isA2aTwoInstanceTestMode } from "./two-instance-test-mode.js";

describe("two-instance test mode", () => {
  it("needs the harness provider AND the one test-only variable", () => {
    expect(
      isA2aTwoInstanceTestMode({ PLAYER_ONE_TEST_HARNESS_PROVIDER: "1", [A2A_TWO_INSTANCE_TEST_ENV]: "40000" }),
    ).toBe(true);
  });

  it("is off for a host that merely runs the harness provider, which a development host may", () => {
    expect(isA2aTwoInstanceTestMode({ PLAYER_ONE_TEST_HARNESS_PROVIDER: "1" })).toBe(false);
    expect(isA2aTwoInstanceTestMode({ PLAYER_ONE_TEST_HARNESS_PROVIDER: "1", [A2A_TWO_INSTANCE_TEST_ENV]: "  " })).toBe(
      false,
    );
  });

  it("is off when the variable is set on an instance with no harness provider", () => {
    expect(isA2aTwoInstanceTestMode({ [A2A_TWO_INSTANCE_TEST_ENV]: "40000" })).toBe(false);
    expect(
      isA2aTwoInstanceTestMode({ PLAYER_ONE_TEST_HARNESS_PROVIDER: "0", [A2A_TWO_INSTANCE_TEST_ENV]: "40000" }),
    ).toBe(false);
    expect(isA2aTwoInstanceTestMode({})).toBe(false);
  });
});
