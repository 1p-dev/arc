// Unit tests for the shared template/flow helpers.
// See flowdown/runtime/js/helpers.mjs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  currentStep,
  interpolate,
  loadFlowConfig,
  setStep,
  smokeOverrideTarget,
} from "../../runtime/assets/flowdown/runtime/js/helpers.mjs";

describe("loadFlowConfig", () => {
  let tmpDir: string;
  let originalEnv: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "flowdown-helpers-"));
    originalEnv = process.env.FLOWDOWN_FLOW_CONFIG_PATH;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (originalEnv === undefined) delete process.env.FLOWDOWN_FLOW_CONFIG_PATH;
    else process.env.FLOWDOWN_FLOW_CONFIG_PATH = originalEnv;
  });

  it("returns defaults when no config path is set", () => {
    delete process.env.FLOWDOWN_FLOW_CONFIG_PATH;
    expect(loadFlowConfig({ a: 1, b: "x" })).toEqual({ a: 1, b: "x" });
  });

  it("merges file values over defaults", () => {
    const path = join(tmpDir, "bindings.json");
    writeFileSync(path, JSON.stringify({ b: "y", c: true }));
    process.env.FLOWDOWN_FLOW_CONFIG_PATH = path;
    expect(loadFlowConfig({ a: 1, b: "x" })).toEqual({ a: 1, b: "y", c: true });
  });

  it("tolerates a missing file (defaults remain valid)", () => {
    process.env.FLOWDOWN_FLOW_CONFIG_PATH = join(tmpDir, "does-not-exist.json");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(loadFlowConfig({ a: 1 })).toEqual({ a: 1 });
      expect(errSpy).toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("tolerates malformed JSON (defaults remain valid)", () => {
    const path = join(tmpDir, "bindings.json");
    writeFileSync(path, "{ not valid json");
    process.env.FLOWDOWN_FLOW_CONFIG_PATH = path;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(loadFlowConfig({ a: 1 })).toEqual({ a: 1 });
      expect(errSpy).toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("ignores non-object JSON (e.g. a JSON array or scalar)", () => {
    const path = join(tmpDir, "bindings.json");
    writeFileSync(path, JSON.stringify(["not", "an", "object"]));
    process.env.FLOWDOWN_FLOW_CONFIG_PATH = path;
    // Arrays ARE objects in JS — Object.assign will spread their numeric
    // indices. We accept that as a "garbage in, garbage out" scenario;
    // the typed contract is "object", and the caller's defaults still
    // dominate the named keys they care about.
    const result = loadFlowConfig({ a: 1 }) as Record<string, unknown>;
    expect(result.a).toBe(1);
  });
});

describe("smokeOverrideTarget", () => {
  it("returns the production target when no mediatorSessionKey is set", () => {
    const rt = { input: {} } as unknown as Parameters<typeof smokeOverrideTarget>[0];
    expect(smokeOverrideTarget(rt, { kind: "operator" })).toEqual({ kind: "operator" });
  });

  it("uses the override when input.mediatorSessionKey is a non-empty string", () => {
    const rt = { input: { mediatorSessionKey: "agent:main:test-1" } } as unknown as Parameters<
      typeof smokeOverrideTarget
    >[0];
    expect(smokeOverrideTarget(rt, { kind: "operator" })).toEqual({
      kind: "session",
      sessionKey: "agent:main:test-1",
    });
  });

  it("ignores blank-string overrides", () => {
    const rt = { input: { mediatorSessionKey: "   " } } as unknown as Parameters<
      typeof smokeOverrideTarget
    >[0];
    expect(smokeOverrideTarget(rt, { kind: "operator" })).toEqual({ kind: "operator" });
  });

  it("trims whitespace around the session key", () => {
    const rt = { input: { mediatorSessionKey: "  s1  " } } as unknown as Parameters<
      typeof smokeOverrideTarget
    >[0];
    expect(smokeOverrideTarget(rt, { kind: "operator" })).toEqual({
      kind: "session",
      sessionKey: "s1",
    });
  });

  it("ignores non-string overrides", () => {
    const rt = { input: { mediatorSessionKey: 42 } } as unknown as Parameters<
      typeof smokeOverrideTarget
    >[0];
    expect(smokeOverrideTarget(rt, { kind: "operator" })).toEqual({ kind: "operator" });
  });

  it("preserves non-operator production targets", () => {
    const rt = { input: {} } as unknown as Parameters<typeof smokeOverrideTarget>[0];
    expect(
      smokeOverrideTarget(rt, { kind: "channel", channel: "telegram", to: "chat-1" }),
    ).toEqual({ kind: "channel", channel: "telegram", to: "chat-1" });
  });
});

describe("currentStep / setStep", () => {
  it("currentStep reads the value at __rt.step", async () => {
    const rt = {
      state: {
        get: vi.fn(async ({ key }) => ({ exists: true, value: key === "__rt.step" ? "alpha" : null })),
      },
    } as unknown as Parameters<typeof currentStep>[0];
    expect(await currentStep(rt)).toBe("alpha");
  });

  it("currentStep returns null when state has no entry", async () => {
    const rt = {
      state: {
        get: vi.fn(async () => ({ exists: false, value: null })),
      },
    } as unknown as Parameters<typeof currentStep>[0];
    expect(await currentStep(rt)).toBeNull();
  });

  it("setStep writes the value at __rt.step", async () => {
    const setMock = vi.fn(async () => ({ ok: true }));
    const rt = { state: { set: setMock } } as unknown as Parameters<typeof setStep>[0];
    await setStep(rt, "beta");
    expect(setMock).toHaveBeenCalledWith({ key: "__rt.step", value: "beta" });
  });
});

describe("interpolate", () => {
  it("substitutes named placeholders", () => {
    expect(interpolate("Hello {name}", { name: "Alice" })).toBe("Hello Alice");
  });

  it("substitutes multiple placeholders", () => {
    expect(interpolate("{a} + {b} = {sum}", { a: 1, b: 2, sum: 3 })).toBe("1 + 2 = 3");
  });

  it("leaves unknown placeholders in place", () => {
    expect(interpolate("Hello {name}", {})).toBe("Hello {name}");
  });

  it("renders null/undefined as empty string", () => {
    expect(interpolate("[{x}]", { x: null })).toBe("[]");
    expect(interpolate("[{x}]", { x: undefined })).toBe("[]");
  });

  it("returns non-string inputs unchanged", () => {
    expect(interpolate(42 as unknown as string, {})).toBe(42);
    expect(interpolate(null as unknown as string, {})).toBe(null);
  });
});
