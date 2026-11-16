import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeRoutingStore,
  grantModelPin,
  readNotRoutableModelKeys,
  readUnavailableModelKeys,
  redeemModelPinGrant,
  routingStoreRevision,
  setModelNotRoutable,
  setRoutingDbPathForTests,
} from "./store.js";

describe("the Not routable model list in the routing store", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("adds and removes a model, reports whether it changed, and bumps the revision only then", () => {
    expect(setModelNotRoutable("openai/gpt-6", true)).toBe(true);
    const revision = routingStoreRevision();
    expect(setModelNotRoutable("openai/gpt-6", true)).toBe(false);
    expect(routingStoreRevision()).toBe(revision);
    expect([...readNotRoutableModelKeys()]).toEqual(["openai/gpt-6"]);
    expect(setModelNotRoutable("openai/gpt-6", false)).toBe(true);
    expect(setModelNotRoutable("openai/gpt-6", false)).toBe(false);
    expect(readNotRoutableModelKeys().size).toBe(0);
  });

  it("is not a hard block: a not-routable model is not among the unavailable keys the pickers refuse", () => {
    setModelNotRoutable("openai/gpt-6", true);
    expect(readUnavailableModelKeys().has("openai/gpt-6")).toBe(false);
  });

  it("spends a grant for a pin once, and not after it lapses", () => {
    const now = 1_000_000;
    expect(redeemModelPinGrant("openai/gpt-6", now)).toBe(false);
    grantModelPin("openai/gpt-6", now + 60_000);
    expect(redeemModelPinGrant("openai/gpt-6", now)).toBe(true);
    expect(redeemModelPinGrant("openai/gpt-6", now)).toBe(false);
    grantModelPin("openai/gpt-6", now + 60_000);
    expect(redeemModelPinGrant("openai/gpt-6", now + 120_000)).toBe(false);
  });
});
