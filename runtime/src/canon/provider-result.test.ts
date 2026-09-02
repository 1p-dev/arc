import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  assessProviderResult,
  attemptProviderDispatch,
  type ProviderResultAssessment,
  registerDispatchFaultHook,
  registerProviderResultClassifier,
} from "./provider-result.js";

type LogCall = { level: string; meta: Record<string, unknown> };

function stubLogger(calls: LogCall[]) {
  const record =
    (level: string) => (_message: string, meta?: Record<string, unknown>) =>
      calls.push({ level, meta: meta ?? {} });
  return {
    subsystem: "canon-classify",
    isEnabled: () => true,
    trace: record("trace"),
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    fatal: record("fatal"),
    raw: () => {},
    child: () => stubLogger(calls),
    // The real SubsystemLogger type carries more internals than assessments need.
  } as never;
}

const OK: ProviderResultAssessment = {
  verdict: "ok",
  profileFailureReason: null,
  shouldRotate: false,
  evidence: {},
};

afterEach(() => {
  __testing.setDepsForTest(null);
  __testing.clearRegistryForTest();
});

describe("assessProviderResult", () => {
  it("prefers the provider's own classifier and logs it as the decider", async () => {
    const calls: LogCall[] = [];
    __testing.setDepsForTest({ logger: stubLogger(calls) });
    registerProviderResultClassifier({
      provider: "acme",
      assess: () => ({
        verdict: "auth_permanent",
        profileFailureReason: "auth_permanent",
        shouldRotate: true,
        evidence: { httpStatus: 401, providerCode: "invalid_refresh_token" },
      }),
    });
    const assessment = await assessProviderResult({
      provider: "acme",
      phase: "dispatch",
      error: new Error("raw provider prose that must not decide anything"),
    });
    expect(assessment.verdict).toBe("auth_permanent");
    expect(assessment.shouldRotate).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].meta).toMatchObject({
      evt: "provider_result",
      provider: "acme",
      classifier: "provider",
      verdict: "auth_permanent",
      status: 401,
      code: "invalid_refresh_token",
    });
  });

  it("falls back to the generic classifier and records got/decided in one line", async () => {
    const calls: LogCall[] = [];
    __testing.setDepsForTest({
      logger: stubLogger(calls),
      genericClassify: () => ({
        failoverReason: "overloaded",
        profileFailureReason: null,
        shouldRotate: false,
        genuineRateLimit: false,
        message: "Provider   returned\n503 Service Unavailable",
      }),
    });
    const assessment = await assessProviderResult({
      provider: "acme",
      phase: "dispatch",
      error: new Error("boom"),
      httpStatus: 503,
    });
    expect(assessment.verdict).toBe("overloaded");
    expect(assessment.profileFailureReason).toBeNull();
    expect(calls[0].meta).toMatchObject({
      classifier: "generic",
      verdict: "overloaded",
      status: 503,
      got: "Provider returned 503 Service Unavailable",
    });
  });

  it("resolves unknown verdicts and bounds the excerpt", async () => {
    const calls: LogCall[] = [];
    __testing.setDepsForTest({
      logger: stubLogger(calls),
      genericClassify: () => ({
        failoverReason: null,
        profileFailureReason: null,
        shouldRotate: false,
        genuineRateLimit: false,
        message: "x".repeat(500),
      }),
    });
    const assessment = await assessProviderResult({
      provider: "acme",
      phase: "probe",
      error: new Error("boom"),
    });
    expect(assessment.verdict).toBe("unknown");
    expect(assessment.evidence.messageExcerpt).toHaveLength(201);
  });
});

describe("attemptProviderDispatch (the named dispatch seam)", () => {
  it("returns the attempt's result untouched on success", async () => {
    __testing.setDepsForTest({ logger: stubLogger([]) });
    const result = await attemptProviderDispatch({
      provider: "acme",
      attempt: async () => "served",
    });
    expect(result).toBe("served");
  });

  it("assesses a failure exactly once, reports it, and rethrows the original error", async () => {
    const calls: LogCall[] = [];
    const generic = vi.fn(() => ({
      failoverReason: "rate_limit" as const,
      profileFailureReason: "rate_limit" as const,
      shouldRotate: true,
      genuineRateLimit: true,
      message: "usage limit exceeded",
    }));
    __testing.setDepsForTest({ logger: stubLogger(calls), genericClassify: generic });
    const boom = new Error("usage limit exceeded");
    const seen: ProviderResultAssessment[] = [];
    await expect(
      attemptProviderDispatch({
        provider: "acme",
        profileId: "acme:work",
        attempt: async () => {
          throw boom;
        },
        onAssessed: (assessment) => seen.push(assessment),
      }),
    ).rejects.toBe(boom);
    expect(generic).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(seen[0].verdict).toBe("rate_limit");
    expect(calls[0].meta).toMatchObject({ profile: "acme:work", verdict: "rate_limit" });
  });

  it("lets an active fault short-circuit with injected provenance and no real attempt", async () => {
    const calls: LogCall[] = [];
    __testing.setDepsForTest({ logger: stubLogger(calls) });
    const syntheticError = new Error("injected: provider overloaded");
    registerDispatchFaultHook(() => ({
      error: syntheticError,
      assessment: {
        ...OK,
        verdict: "overloaded",
        injected: { faultId: "fault-123" },
      },
    }));
    const attempt = vi.fn(async () => "never");
    const seen: ProviderResultAssessment[] = [];
    await expect(
      attemptProviderDispatch({
        provider: "acme",
        attempt,
        onAssessed: (assessment) => seen.push(assessment),
      }),
    ).rejects.toBe(syntheticError);
    expect(attempt).not.toHaveBeenCalled();
    expect(seen[0].injected).toEqual({ faultId: "fault-123" });
    expect(calls[0].meta).toMatchObject({
      classifier: "fault",
      injected: true,
      fault: "fault-123",
    });
  });

  it("keeps injected provenance through re-assessment of a marked error (the runner path)", async () => {
    const calls: LogCall[] = [];
    const generic = vi.fn();
    __testing.setDepsForTest({ logger: stubLogger(calls), genericClassify: generic as never });
    registerDispatchFaultHook(() => ({
      error: new Error("injected: benched"),
      assessment: {
        ...OK,
        verdict: "auth",
        profileFailureReason: "auth",
        shouldRotate: true,
        injected: { faultId: "drill-9" },
      },
    }));
    const { consultDispatchFault, assessProviderResult } = await import("./provider-result.js");
    const fault = consultDispatchFault({ provider: "acme", profileId: "acme:a" });
    expect(fault).toBeTruthy();
    // The runner surfaces the throw as promptError and re-assesses it: the
    // marker must return the ORIGINAL assessment, provenance intact, without
    // touching the generic classifier.
    const reassessed = await assessProviderResult({
      provider: "acme",
      phase: "dispatch",
      error: fault!.error,
    });
    expect(reassessed.injected).toEqual({ faultId: "drill-9" });
    expect(reassessed.shouldRotate).toBe(true);
    expect(generic).not.toHaveBeenCalled();
    expect(calls[0].meta).toMatchObject({ classifier: "fault", fault: "drill-9" });
  });

  it("proceeds for real when the fault hook declines", async () => {
    __testing.setDepsForTest({ logger: stubLogger([]) });
    registerDispatchFaultHook(() => null);
    const result = await attemptProviderDispatch({
      provider: "acme",
      attempt: async () => 42,
    });
    expect(result).toBe(42);
  });
});
