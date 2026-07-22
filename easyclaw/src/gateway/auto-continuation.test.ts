import { afterEach, describe, expect, test, vi } from "vitest";
import {
  classifyToolsLoadContinuation,
  clearAutoContinuationPending,
  peekAutoContinuationPending,
} from "./auto-continuation.js";

type AutoContinuationGlobal = typeof globalThis & {
  __g1_peekAutoContinuationPending?: (sessionKey: string) => unknown;
  __g1_clearAutoContinuationPending?: (sessionKey: string, continuationId: string) => void;
};

const g = globalThis as AutoContinuationGlobal;

afterEach(() => {
  delete g.__g1_peekAutoContinuationPending;
  delete g.__g1_clearAutoContinuationPending;
});

describe("auto-continuation gateway bridge", () => {
  test("normalises plugin-owned pending continuation state", () => {
    const pending = {
      kind: "tools_load",
      continuationId: "continuation-1",
      scheduledAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    };
    g.__g1_peekAutoContinuationPending = (sessionKey) =>
      sessionKey === "agent:main:aa:session" ? pending : null;

    expect(peekAutoContinuationPending("agent:main:aa:session")).toEqual(pending);
    expect(peekAutoContinuationPending("agent:main:aa:other")).toBeNull();
  });

  test("drops expired or malformed pending continuation state", () => {
    g.__g1_peekAutoContinuationPending = () => ({
      kind: "tools_load",
      scheduledAt: Date.now() - 120_000,
      expiresAt: Date.now() - 1,
    });

    expect(peekAutoContinuationPending("agent:main:aa:session")).toBeNull();

    g.__g1_peekAutoContinuationPending = () => ({ scheduledAt: Date.now() });
    expect(peekAutoContinuationPending("agent:main:aa:session")).toBeNull();
  });

  test("clears plugin-owned pending continuation state through the bridge", () => {
    const clear = vi.fn();
    g.__g1_clearAutoContinuationPending = clear;

    clearAutoContinuationPending("agent:main:aa:session", "continuation-1");

    expect(clear).toHaveBeenCalledWith("agent:main:aa:session", "continuation-1");
  });

  test("classifies only a different known continuation as superseded", () => {
    g.__g1_peekAutoContinuationPending = () => ({
      kind: "tools_load",
      continuationId: "current-continuation",
      expiresAt: Date.now() + 60_000,
    });

    expect(
      classifyToolsLoadContinuation("agent:main:aa:session", {
        kind: "internal_system",
        sourceTool: "tools_load",
        continuationId: "current-continuation",
      }),
    ).toBe("current");
    expect(
      classifyToolsLoadContinuation("agent:main:aa:session", {
        kind: "internal_system",
        sourceTool: "tools_load",
        continuationId: "older-continuation",
      }),
    ).toBe("superseded");
  });

  test("fails open when correlation state is unavailable", () => {
    expect(
      classifyToolsLoadContinuation("agent:main:aa:session", {
        kind: "internal_system",
        sourceTool: "tools_load",
        continuationId: "continuation-after-restart",
      }),
    ).toBe("unknown");

    g.__g1_peekAutoContinuationPending = () => ({
      kind: "tools_load",
      expiresAt: Date.now() + 60_000,
    });
    expect(
      classifyToolsLoadContinuation("agent:main:aa:session", {
        kind: "internal_system",
        sourceTool: "tools_load",
        continuationId: "continuation-from-legacy-state",
      }),
    ).toBe("unknown");
  });

  test("does not classify unrelated internal messages", () => {
    expect(
      classifyToolsLoadContinuation("agent:main:aa:session", {
        kind: "internal_system",
        sourceTool: "another_tool",
        continuationId: "continuation-1",
      }),
    ).toBe("not_tools_load");
  });
});
