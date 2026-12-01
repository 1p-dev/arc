/**
 * The host's side of an `account-billing` request (review-693 fix (a)): the card is checked by the owner-billing
 * module as the account stands, and Allow hands that module the card and its record, so Allow writes exactly the
 * card's change as the agent's change the operator allowed (`gateway/owner-billing/request.ts`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PermissionRequestChange } from "../canon/permission-requests.js";
import type { PermissionRequestRecord } from "./registry.js";

const billing = vi.hoisted(() => ({
  checkAccountBillingChange: vi.fn((_change: unknown): string | null => null),
  applyAccountBillingRequest: vi.fn(async (_change: unknown, _record: unknown) => {}),
}));
vi.mock("../gateway/owner-billing/request.js", () => billing);

const { createPermissionRequestHost } = await import("./host.js");

const host = createPermissionRequestHost({
  appendSystemEntry: async () => undefined,
  deliverSystemSessionInput: async () => undefined,
  log: { info: () => {}, warn: () => {} },
});
const helper = { id: "main", name: "Nova", sandboxed: false };

const change = {
  kind: "account-billing",
  profileId: "cliproxy:default",
  provider: "cliproxy",
  label: "CLIProxyAPI",
  mode: "flat_rate",
  before: "pay_per_use",
  digest: "a".repeat(64),
} as PermissionRequestChange;

const record: PermissionRequestRecord = {
  id: "req-1",
  requesterId: "main",
  requesterName: "Nova",
  targetId: "main",
  targetName: "Nova",
  change,
  question: "Nova asks to set how CLIProxyAPI bills",
  asked: "set how CLIProxyAPI bills",
  reason: "it runs on subscriptions",
  sessionKey: "agent:main:main",
  status: "pending",
  createdAtMs: 0,
  expiresAtMs: 1,
};

beforeEach(() => {
  billing.checkAccountBillingChange.mockReset().mockReturnValue(null);
  billing.applyAccountBillingRequest.mockReset().mockResolvedValue(undefined);
});

describe("the host and an account-billing request", () => {
  it("raises the card only when the owner-billing check passes", async () => {
    expect(await host.checkChange?.(helper, change)).toBeNull();
    billing.checkAccountBillingChange.mockReturnValueOnce("its billing changed since you read it");
    expect(await host.checkChange?.(helper, change)).toBe("its billing changed since you read it");
  });

  it("Allow hands the card and its record to the owner-billing module, and nothing else writes", async () => {
    await host.apply(record);
    expect(billing.applyAccountBillingRequest).toHaveBeenCalledWith(change, record);
  });

  it("an Allow the module refuses fails, so the card says nothing was changed", async () => {
    billing.applyAccountBillingRequest.mockRejectedValueOnce(new Error("Nothing was changed: it changed. Ask again."));
    await expect(host.apply(record)).rejects.toThrow("Nothing was changed");
  });
});
