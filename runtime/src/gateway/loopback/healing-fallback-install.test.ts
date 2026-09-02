// The healing pass's last-resort backend, registered on the healing host slot
// from the gateway's boot instead of imported by `flowdown/runtime/healing.ts`.
//
// What is worth pinning here is that the registration carries the REAL pair --
// the same predicate healing used to call inline and the same loopback backend
// factory -- because the whole point of the move is that healing can no longer
// see either of them. A registration that carried a plausible stand-in would
// pass every other check in the ladder.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearFlowRuntimeHealingFallbackForTests,
  clearFlowRuntimeHealingHostForTests,
  getFlowRuntimeHealingFallbackBackend,
  getFlowRuntimeHealingHost,
} from "../../flowdown/runtime/healing-host.js";

const stopped = vi.hoisted(() => ({ count: 0 }));

vi.mock("../client.js", () => ({
  GatewayClient: class {
    constructor(public options: { onHelloOk?: () => void }) {}
    start() {
      queueMicrotask(() => this.options.onHelloOk?.());
    }
    stop() {
      stopped.count += 1;
    }
    request<T>() {
      return Promise.resolve({} as T);
    }
  },
}));

const { installFlowRuntimeHealingLoopbackFallback } = await import("./healing-fallback-install.js");

beforeEach(() => {
  stopped.count = 0;
  clearFlowRuntimeHealingHostForTests();
  clearFlowRuntimeHealingFallbackForTests();
  installFlowRuntimeHealingLoopbackFallback();
});

afterEach(() => {
  clearFlowRuntimeHealingHostForTests();
  clearFlowRuntimeHealingFallbackForTests();
});

describe("the loopback healing fallback registration", () => {
  it("registers a fallback and no host", () => {
    expect(getFlowRuntimeHealingFallbackBackend()).toBeDefined();
    expect(getFlowRuntimeHealingHost()).toBeUndefined();
  });

  it("carries the real scope predicate, not a stand-in", () => {
    const fallback = getFlowRuntimeHealingFallbackBackend()!;

    // The two messages production throws when a caller has no request scope.
    expect(
      fallback.handles(
        new Error("Plugin runtime subagent methods are only available during a gateway request."),
      ),
    ).toBe(true);
    expect(
      fallback.handles(
        new Error(
          "Plugin subagent dispatch requires a gateway request scope (method: agent). No scope set and no fallback context available.",
        ),
      ),
    ).toBe(true);
    // The control: an ordinary failure is not a reason to open a socket.
    expect(fallback.handles(new Error("subagent runtime unavailable: no agent configured"))).toBe(
      false,
    );
    expect(fallback.handles(undefined)).toBe(false);
  });

  it("opens the loopback gateway backend, and the caller closes it", async () => {
    const backend = await getFlowRuntimeHealingFallbackBackend()!.create();

    expect(backend.kind).toBe("loopback-gateway");
    await backend.close();
    expect(stopped.count).toBe(1);
  });

  /**
   * The gateway boot registers this at module evaluation and can be re-entered
   * in one process. A repeat is a no-op on the slot, never a throw: a slot that
   * refused its second registration is what took mai down on deploy 63.
   */
  it("is idempotent across registration passes", () => {
    const first = getFlowRuntimeHealingFallbackBackend();

    expect(() => installFlowRuntimeHealingLoopbackFallback()).not.toThrow();
    installFlowRuntimeHealingLoopbackFallback();

    expect(getFlowRuntimeHealingFallbackBackend()).toBe(first);
  });
});
