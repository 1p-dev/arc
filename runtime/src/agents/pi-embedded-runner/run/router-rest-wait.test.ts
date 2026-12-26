import { afterEach, describe, expect, it } from "vitest";
import { markGatewayDraining, resetAllLanes } from "../../../process/command-queue.js";
import { offerRunModelSwitch } from "./model-switch-seam.js";
import {
  ROUTER_REST_WAIT_MAX_MS,
  routerRestFailure,
  routerRestNoticeText,
  routerRestWaitMs,
  waitOutRouterRest,
} from "./router-rest-wait.js";

const NOW = 1_800_000_000_000;

describe("how long a turn waits out a router's rest", () => {
  it("waits for the rest plus a spread of up to five seconds", () => {
    expect(routerRestWaitMs(NOW + 60_000, NOW, () => 0)).toBe(60_000);
    expect(routerRestWaitMs(NOW + 60_000, NOW, () => 0.999)).toBe(64_995);
    expect(routerRestWaitMs(NOW - 1, NOW, () => 0)).toBe(0);
  });

  it("does not wait for a router that asks for longer than the limit", () => {
    expect(routerRestWaitMs(NOW + ROUTER_REST_WAIT_MAX_MS, NOW, () => 0)).toBe(ROUTER_REST_WAIT_MAX_MS);
    expect(routerRestWaitMs(NOW + ROUTER_REST_WAIT_MAX_MS + 1, NOW, () => 0)).toBeUndefined();
  });

  it("names the provider as Arc does, and says how long only when it is about a minute", () => {
    expect(routerRestNoticeText("openai-codex", 60_000)).toBe(
      "ChatGPT is overloaded. Arc will try again in about a minute.",
    );
    expect(routerRestNoticeText("anthropic", 44_999)).toBe("Claude is overloaded. Arc will try again shortly.");
    const failure = routerRestFailure({ provider: "openai-codex", model: "gpt-6.3-astra", error: "overloaded" });
    expect(failure.text).toBe("ChatGPT is still overloaded after a second try. Please try again in a few minutes.");
    // The chat's card writes its own words for an overload unless it is given these.
    expect(failure.card).toMatchObject({
      reason: "overloaded",
      title: "ChatGPT is still overloaded after a second try",
      message: "Please try again in a few minutes.",
    });
    // "Why am I seeing this?" says the model was asked and failed, not that it was passed over.
    expect(failure.card.attempts).toEqual([expect.objectContaining({ dispatched: true })]);
    expect(failure.card.trace.map((step) => step.outcome)).toEqual(["failed"]);
  });
});

describe("a gateway that begins to stop during the wait's last sleep", () => {
  afterEach(() => {
    resetAllLanes();
  });

  const wait = () =>
    waitOutRouterRest({
      waitMs: 40,
      sessionKey: "agent:test:draining",
      current: { provider: "openai", model: "mock-1" },
      acceptsModelSwitch: true,
      accountChanged: () => false,
      messageWaitsBehind: () => false,
    });

  it("ends the wait, whatever else it would have come to", async () => {
    const over = wait();
    markGatewayDraining("restart");
    expect(await over).toEqual({ kind: "ended" });
    resetAllLanes();

    const switched = wait();
    expect(offerRunModelSwitch("agent:test:draining", { provider: "anthropic", model: "other" }).accepted).toBe(true);
    markGatewayDraining("restart");
    expect(await switched).toEqual({ kind: "ended" });
  });
});
