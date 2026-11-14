/**
 * The host's side of a `model-pin` request: the card is raised only for a model
 * that is still in the Not routable list, and approving stores one grant that
 * the pin writer spends.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MODEL_PIN_GRANT_TTL_MS } from "../agents/model-pin-approval.js";
import {
  closeRoutingStore,
  redeemModelPinGrant,
  setModelNotRoutable,
  setRoutingDbPathForTests,
} from "../agents/routing/store.js";
import type { PermissionRequestChange } from "../canon/permission-requests.js";
import { createPermissionRequestHost } from "./host.js";
import type { PermissionRequestRecord } from "./registry.js";

const change: PermissionRequestChange = {
  kind: "model-pin",
  provider: "player-one-fixture-host",
  model: "fixture-flagship",
  label: "Fixture Flagship",
};
const key = "player-one-fixture-host/fixture-flagship";

const host = createPermissionRequestHost({
  appendSystemEntry: async () => undefined,
  deliverSystemSessionInput: async () => undefined,
  log: { info: () => {}, warn: () => {} },
});
const helper = { id: "helper", name: "Helper", sandboxed: false };

function record(): PermissionRequestRecord {
  return {
    id: "req-1",
    requesterId: "helper",
    requesterName: "Helper",
    targetId: "helper",
    targetName: "Helper",
    change,
    question: "Helper asks to use Fixture Flagship",
    asked: "use Fixture Flagship",
    status: "pending",
    createdAtMs: 0,
    expiresAtMs: 1,
  };
}

describe("the host and a model-pin request", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("raises the card for a model that is kept out, and says so when it is not", async () => {
    expect(await host.checkChange?.(helper, change)).toContain("needs no approval");
    setModelNotRoutable(key, true);
    expect(await host.checkChange?.(helper, change)).toBeNull();
  });

  it("stores one grant on approval, spent by the first pin and good for the window", async () => {
    setModelNotRoutable(key, true);
    await host.apply(record());
    expect(redeemModelPinGrant(key)).toBe(true);
    expect(redeemModelPinGrant(key)).toBe(false);
    await host.apply(record());
    expect(redeemModelPinGrant(key, Date.now() + MODEL_PIN_GRANT_TTL_MS + 1_000)).toBe(false);
  });
});
