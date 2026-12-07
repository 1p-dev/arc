import { describe, expect, it } from "vitest";
import {
  PERMISSION_REQUEST_KINDS,
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindIsInstanceWide,
} from "./permission-requests.js";

/**
 * The harness-pool card: an account that can bill goes into a coding harness's own list only on the operator's yes,
 * on a card that names the account, how it bills and that the harness then uses it by itself.
 */

const ADD = {
  kind: "harness-pool",
  harness: "claude",
  harnessLabel: "Claude Code",
  profileId: "openai:key",
  provider: "openai",
  label: "OpenAI",
  phrase: "pay_per_use",
};

describe("the harness-pool card", () => {
  it("is a kind about the instance, not an agent", () => {
    expect(PERMISSION_REQUEST_KINDS).toContain("harness-pool");
    expect(permissionRequestKindIsInstanceWide("harness-pool")).toBe(true);
  });

  it("asks to add the account to the harness's accounts, saying how it bills", () => {
    const parsed = normalizePermissionRequestChange({ ...ADD, position: 1 });
    if (!parsed.ok) {
      throw new Error(parsed.reason);
    }
    expect(parsed.change).toMatchObject({
      kind: "harness-pool",
      harness: "claude",
      profileId: "openai:key",
      position: 1,
    });
    expect(describePermissionRequest({ requester: "Nova", target: "Nova", self: true }, parsed.change)).toBe(
      "Nova asks to add the account OpenAI, which bills per use, to Claude Code's accounts, so that Claude Code uses it by itself in the list's order",
    );
    expect(
      describePermissionRequestOutcome({ requester: "Nova", target: "Nova", self: true }, parsed.change, "denied"),
    ).toContain("Nothing changed");
  });

  it.each([
    ["an account that cannot bill, which needs no card", { phrase: "in_your_plan" }],
    ["a phrase that is not a billing phrase", { phrase: "cheap" }],
    ["a harness that is not a routing name", { harness: "Claude Code" }],
    ["a label over two lines", { label: "OpenAI\nNow" }],
    ["a place that is not one", { position: -1 }],
  ])("refuses %s", (_label, override) => {
    expect(normalizePermissionRequestChange({ ...ADD, ...override })).toMatchObject({ ok: false });
  });
});

describe("the harness-binding card (confirmable agent path)", () => {
  it("is registered as an instance-wide kind and normalizes Mode 1 and Mode 2 bindings", () => {
    expect(PERMISSION_REQUEST_KINDS).toContain("harness-binding");
    expect(permissionRequestKindIsInstanceWide("harness-binding")).toBe(true);

    const mode1 = normalizePermissionRequestChange({
      kind: "harness-binding",
      harness: "claude",
      harnessLabel: "Claude Code",
      poolId: "Studio",
      poolName: "Studio Pool",
      routingProfile: "coding",
    });
    if (!mode1.ok || mode1.change.kind !== "harness-binding") {
      throw new Error(mode1.ok ? "wrong kind" : mode1.reason);
    }
    expect(mode1.change).toEqual({
      kind: "harness-binding",
      harness: "claude",
      harnessLabel: "Claude Code",
      poolId: "studio",
      poolName: "Studio Pool",
      routingProfile: "coding",
    });
    expect(describePermissionRequest({ requester: "Nova", target: "Nova", self: true }, mode1.change)).toContain(
      "Studio Pool (studio)",
    );
    expect(
      describePermissionRequestOutcome({ requester: "Nova", target: "Nova", self: true }, mode1.change, "approved"),
    ).toContain("applies from the next request");

    const mode2 = normalizePermissionRequestChange({
      kind: "harness-binding",
      harness: "antigravity",
      harnessLabel: "Antigravity",
      defaultMachineId: "mac-studio",
    });
    expect(mode2).toMatchObject({
      ok: true,
      change: { kind: "harness-binding", harness: "antigravity", defaultMachineId: "mac-studio" },
    });

    // Empty patch or mixed Mode 1 + Mode 2 are rejected.
    expect(
      normalizePermissionRequestChange({ kind: "harness-binding", harness: "claude", harnessLabel: "Claude Code" }),
    ).toMatchObject({ ok: false });
    expect(
      normalizePermissionRequestChange({
        kind: "harness-binding",
        harness: "claude",
        harnessLabel: "Claude Code",
        poolId: "studio",
        defaultMachineId: "mac-studio",
      }),
    ).toMatchObject({ ok: false });
  });

  it("applies approved bindings via writeHarnessBinding and fails stale if the pool disappeared or renamed", async () => {
    const { applyHarnessBindingRequest } = await import("../gateway/harness-pool/request.js");
    const { PermissionRequestStaleError } = await import("../permission-requests/registry.js");
    let written: unknown;
    applyHarnessBindingRequest(
      {
        kind: "harness-binding",
        harness: "claude",
        harnessLabel: "Claude Code",
        poolId: "studio",
        poolName: "Studio Pool",
        routingProfile: "coding",
      },
      {
        readRecord: () => ({ accounts: [] }),
        writeRecord: (_harness, record) => {
          written = record;
        },
        readPool: (id) =>
          id === "studio"
            ? { id: "studio", name: "Studio Pool", isDefault: false, accountOrder: [], strategy: { kind: "inherit" } }
            : undefined,
      },
    );
    expect(written).toMatchObject({ poolId: "studio", routingProfile: "coding" });

    expect(() =>
      applyHarnessBindingRequest(
        {
          kind: "harness-binding",
          harness: "claude",
          harnessLabel: "Claude Code",
          poolId: "studio",
          poolName: "Studio Pool",
        },
        {
          readRecord: () => ({ accounts: [] }),
          writeRecord: () => {},
          readPool: () => undefined,
        },
      ),
    ).toThrow(PermissionRequestStaleError);

    expect(() =>
      applyHarnessBindingRequest(
        {
          kind: "harness-binding",
          harness: "claude",
          harnessLabel: "Claude Code",
          poolId: "studio",
          poolName: "Studio Pool",
        },
        {
          readRecord: () => ({ accounts: [] }),
          writeRecord: () => {},
          readPool: () => ({
            id: "studio",
            name: "Renamed Pool",
            isDefault: false,
            accountOrder: [],
            strategy: { kind: "inherit" },
          }),
        },
      ),
    ).toThrow(PermissionRequestStaleError);
  });
});
