import type { StreamFn } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isModelSwitchSeamPause,
  MODEL_SWITCH_SEAM_PAUSE_MESSAGE,
  type ModelSwitchTarget,
  offerRunModelSwitch,
  registerRunModelSwitch,
  resetRunModelSwitchHandlersForTests,
  wrapStreamFnModelSwitchSeam,
} from "./model-switch-seam.js";

const TARGET = { provider: "anthropic", model: "claude-opus-5-5" };

describe("model switch seam", () => {
  afterEach(() => {
    resetRunModelSwitchHandlersForTests();
  });

  it("offers a switch to the session's live run, and to nothing once it is cleaned up", () => {
    const handler = vi.fn(() => ({ accepted: true as const }));
    const cleanup = registerRunModelSwitch(["agent:main:web:1", "sandbox-1"], handler);

    expect(offerRunModelSwitch("agent:main:web:1", TARGET)).toEqual({ accepted: true });
    expect(offerRunModelSwitch("sandbox-1", TARGET)).toEqual({ accepted: true });
    expect(handler).toHaveBeenCalledWith(TARGET);

    cleanup();
    expect(offerRunModelSwitch("agent:main:web:1", TARGET)).toEqual({ accepted: false, reason: "no_live_run" });
  });

  it("leaves a later attempt's handler in place when an earlier one cleans up", () => {
    const first = registerRunModelSwitch(["k"], () => ({ accepted: true }));
    registerRunModelSwitch(["k"], () => ({ accepted: false, reason: "unchanged" }));
    first();
    expect(offerRunModelSwitch("k", TARGET)).toEqual({ accepted: false, reason: "unchanged" });
  });

  it("pauses before the provider call only while a switch is pending", async () => {
    const base = vi.fn((() => "streamed") as unknown as StreamFn);
    let pending: ModelSwitchTarget | undefined;
    const onPause = vi.fn();
    const wrapped = wrapStreamFnModelSwitchSeam(base, { pending: () => pending, onPause });
    const args = [{} as never, {} as never, undefined] as const;

    expect(wrapped(...args)).toBe("streamed");

    pending = TARGET;
    let thrown: unknown;
    try {
      void wrapped(...args);
    } catch (error) {
      thrown = error;
    }
    expect(isModelSwitchSeamPause(thrown)).toBe(true);
    expect((thrown as Error).message).toBe(MODEL_SWITCH_SEAM_PAUSE_MESSAGE);
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(base).toHaveBeenCalledTimes(1);
  });
});
