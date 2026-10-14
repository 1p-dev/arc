import { describe, expect, it } from "vitest";
import {
  isMinimalTestGateway,
  isMinimalTestGatewayDisabled,
  isMinimalTestGatewayRequested,
  isVitestRun,
  MINIMAL_TEST_GATEWAY_ENV,
  requestMinimalTestGateway,
} from "./test-gateway-mode.js";

const LEGACY_ENV = "PLAYER_ONE_TEST_MINIMAL_GATEWAY";

describe("isVitestRun", () => {
  it("reads the marker vitest actually writes", () => {
    // THE DEFECT, in one line: both gates in server.impl.ts compared this
    // against "1", and vitest writes "true" (so does test/setup.ts). Everything
    // downstream of that comparison was dead for months.
    expect(isVitestRun({ VITEST: "true" })).toBe(true);
    expect(process.env.VITEST).toBe("true");
    expect(isVitestRun()).toBe(true);
  });

  it("reads the marker a hand-written launcher writes", () => {
    // The A2A harness (test/a2a/instance-roots.ts) spawns its gateway
    // children with VITEST=1, as the deleted test/helpers/gateway-e2e-harness.ts
    // did before it. That spelling was the only one the old comparison ever
    // agreed with, and it must keep working.
    expect(isVitestRun({ VITEST: "1" })).toBe(true);
  });

  it("is false off the test runner", () => {
    expect(isVitestRun({})).toBe(false);
    expect(isVitestRun({ VITEST: "" })).toBe(false);
    expect(isVitestRun({ VITEST: "   " })).toBe(false);
  });
});

describe("isMinimalTestGateway", () => {
  it("needs the test runner AND the opt-in", () => {
    expect(isMinimalTestGateway({ VITEST: "true", [MINIMAL_TEST_GATEWAY_ENV]: "1" })).toBe(true);
    expect(isMinimalTestGateway({ VITEST: "1", [MINIMAL_TEST_GATEWAY_ENV]: "1" })).toBe(true);
    expect(isMinimalTestGateway({ VITEST: "true" })).toBe(false);
  });

  it("cannot be turned on outside a test run", () => {
    // A stray opt-in in a tenant's environment must never hand an operator a
    // gateway with its resource monitor, governor and safeguards missing.
    expect(isMinimalTestGateway({ [MINIMAL_TEST_GATEWAY_ENV]: "1" })).toBe(false);
    expect(isMinimalTestGateway({ [LEGACY_ENV]: "1" })).toBe(false);
  });

  it("accepts the Player One spelling of the opt-in", () => {
    // applyPlayerOneEnvAliases is deliberately suppressed under vitest, so the pair
    // has to be resolved at the read rather than at boot.
    expect(isMinimalTestGateway({ VITEST: "true", [LEGACY_ENV]: "1" })).toBe(true);
  });

  it("takes an explicit off for an answer, in either spelling", () => {
    // This is what test:gateway:full-boot sets.
    for (const off of ["0", "false", "off", "no", "FALSE"]) {
      expect(isMinimalTestGateway({ VITEST: "true", [MINIMAL_TEST_GATEWAY_ENV]: off })).toBe(false);
      expect(isMinimalTestGatewayDisabled({ [MINIMAL_TEST_GATEWAY_ENV]: off })).toBe(true);
    }
    expect(isMinimalTestGateway({ VITEST: "true", [LEGACY_ENV]: "0" })).toBe(false);
    expect(isMinimalTestGatewayDisabled({})).toBe(false);
    expect(isMinimalTestGatewayDisabled({ [MINIMAL_TEST_GATEWAY_ENV]: "1" })).toBe(false);
  });

  it("reports the opt-in on its own", () => {
    expect(isMinimalTestGatewayRequested({ [MINIMAL_TEST_GATEWAY_ENV]: "1" })).toBe(true);
    expect(isMinimalTestGatewayRequested({ [MINIMAL_TEST_GATEWAY_ENV]: "0" })).toBe(false);
    expect(isMinimalTestGatewayRequested({})).toBe(false);
  });
});

describe("requestMinimalTestGateway", () => {
  it("opts a suite in", () => {
    const env: NodeJS.ProcessEnv = { VITEST: "true" };
    requestMinimalTestGateway(env);
    expect(env[MINIMAL_TEST_GATEWAY_ENV]).toBe("1");
    expect(isMinimalTestGateway(env)).toBe(true);
  });

  it("leaves an explicit off alone, in either spelling", () => {
    // installGatewayTestHooks calls this before EVERY gateway test. A plain
    // assignment here would put the flag back on between the full-boot lane's
    // launcher setting it to 0 and the boot reading it, and the lane would
    // silently measure the minimal boot it exists to avoid.
    const env: NodeJS.ProcessEnv = { VITEST: "true", [MINIMAL_TEST_GATEWAY_ENV]: "0" };
    requestMinimalTestGateway(env);
    expect(env[MINIMAL_TEST_GATEWAY_ENV]).toBe("0");
    expect(isMinimalTestGateway(env)).toBe(false);

    const legacyOff: NodeJS.ProcessEnv = { VITEST: "true", [LEGACY_ENV]: "0" };
    requestMinimalTestGateway(legacyOff);
    expect(legacyOff[MINIMAL_TEST_GATEWAY_ENV]).toBeUndefined();
    expect(isMinimalTestGateway(legacyOff)).toBe(false);
  });

  it("is idempotent", () => {
    const env: NodeJS.ProcessEnv = { VITEST: "true" };
    requestMinimalTestGateway(env);
    requestMinimalTestGateway(env);
    expect(env[MINIMAL_TEST_GATEWAY_ENV]).toBe("1");
  });
});
