/**
 * The host's side of a `model-default` request: before the card is raised it
 * asks whether the model can still be set, and an approval writes it through
 * the model-defaults helper (config.get then config.patch, the admin page's
 * path). The helper is faked here; its own tests pin what it writes.
 */
import { describe, expect, it, vi } from "vitest";
import type { PermissionRequestChange } from "../canon/permission-requests.js";
import type { PermissionRequestRecord } from "./registry.js";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(
    async (): Promise<{ ok: true; resolved: unknown } | { ok: false; reason: string }> => ({
      ok: true,
      resolved: {},
    }),
  ),
  apply: vi.fn(async (): Promise<void> => {}),
}));

vi.mock("../agents/tools/model-defaults.js", () => ({
  resolveModelDefaultChange: mocks.resolve,
  applyModelDefaultChange: mocks.apply,
}));

const { createPermissionRequestHost } = await import("./host.js");

const change: PermissionRequestChange = {
  kind: "model-default",
  setting: "speech",
  provider: "player-one-fixture-voice",
  model: "fixture-speech-fast",
  label: "Fixture Voice Speech Fast",
};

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
    question: "Helper asks to make Fixture Voice Speech Fast the default speech model",
    asked: "make Fixture Voice Speech Fast the default speech model",
    status: "pending",
    createdAtMs: 0,
    expiresAtMs: 1,
  };
}

describe("the host and a model-default request", () => {
  it("lets the card be raised when the model can be set, and gives the reason when it cannot", async () => {
    expect(await host.checkChange?.(helper, change)).toBeNull();
    mocks.resolve.mockResolvedValueOnce({ ok: false, reason: "the provider has no account on this instance" });
    expect(await host.checkChange?.(helper, change)).toBe("the provider has no account on this instance");
    expect(mocks.resolve).toHaveBeenCalledWith(change);
  });

  it("writes an approved change through the helper, and lets its failure keep the request open", async () => {
    await host.apply(record());
    expect(mocks.apply).toHaveBeenCalledWith(change);
    mocks.apply.mockRejectedValueOnce(new Error("This can't be made now: switched off. Nothing was changed."));
    await expect(host.apply(record())).rejects.toThrow("Nothing was changed");
  });
});
