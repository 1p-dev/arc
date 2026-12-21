import { describe, expect, it } from "vitest";
import type { HarnessPoolRequestChange } from "./permission-requests-harness-pool.js";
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
    ["an unknown cross-project code", { code: "something_else" }],
    [
      "another project's account without naming both projects",
      { phrase: "in_your_plan", code: "harness_pool_account_in_other_project", otherProject: "Beta" },
    ],
    [
      "a multiline otherProject name",
      {
        phrase: "in_your_plan",
        code: "harness_pool_account_in_other_project",
        otherProject: "Beta\nLine2",
        harnessProject: "Alpha",
      },
    ],
  ])("refuses %s", (_label, override) => {
    expect(normalizePermissionRequestChange({ ...ADD, ...override })).toMatchObject({ ok: false });
  });

  it("accepts another project's plan account card and names both projects in its description", () => {
    const parsed = normalizePermissionRequestChange({
      kind: "harness-pool",
      harness: "claude",
      harnessLabel: "Claude Code",
      profileId: "anthropic:other",
      provider: "anthropic",
      label: "External Sign-In",
      phrase: "in_your_plan",
      code: "harness_pool_account_in_other_project",
      otherProject: "Orion",
      harnessProject: "Alpha",
      otherProjectReason: "anthropic:other belongs to Orion, not Alpha (Claude Code).",
      otherPoolIds: ["orion-pool"],
      harnessPoolId: "default",
    });
    if (!parsed.ok) {
      throw new Error(parsed.reason);
    }
    expect(parsed.change).toMatchObject({ otherPoolIds: ["orion-pool"], harnessPoolId: "default" });
    // Pool ids are ids, nothing else.
    for (const bad of [{ otherPoolIds: "orion-pool" }, { otherPoolIds: ["Orion Pool"] }, { harnessPoolId: "a b" }]) {
      expect(
        normalizePermissionRequestChange({
          kind: "harness-pool",
          harness: "claude",
          harnessLabel: "Claude Code",
          profileId: "anthropic:other",
          provider: "anthropic",
          label: "External Sign-In",
          phrase: "in_your_plan",
          code: "harness_pool_account_in_other_project",
          otherProject: "Orion",
          harnessProject: "Alpha",
          ...bad,
        }).ok,
      ).toBe(false);
    }
    expect(parsed.change).toMatchObject({
      kind: "harness-pool",
      harness: "claude",
      profileId: "anthropic:other",
      phrase: "in_your_plan",
      code: "harness_pool_account_in_other_project",
      otherProject: "Orion",
      harnessProject: "Alpha",
    });
    const asked = describePermissionRequest({ requester: "Nova", target: "Nova", self: true }, parsed.change);
    expect(asked).toContain("Orion");
    expect(asked).toContain("Alpha");
    expect(asked).toContain("Claude Code");
    // Settlement outcomes sent back to the asking agent stay neutral and never leak the other project's name.
    const approvedOutcome = describePermissionRequestOutcome(
      { requester: "Nova", target: "Nova", self: true },
      parsed.change,
      "approved",
    );
    expect(approvedOutcome).toContain("another project");
    expect(approvedOutcome).not.toContain("Orion");
    // Stored, never promised as used: the harness uses only its own pool's accounts.
    expect(approvedOutcome).toContain("may never be used");
    expect(approvedOutcome).not.toContain("uses it in the list's order");
    expect(asked).toContain("may never be used");
    expect(asked).not.toContain("uses it by itself");
    const billingAsked = describePermissionRequest(
      { requester: "Nova", target: "Nova", self: true },
      { ...(parsed.change as HarnessPoolRequestChange), phrase: "pay_per_use" },
    );
    expect(billingAsked).toContain("bills per use");
    expect(billingAsked).toContain("may never be used");
    // Same-project cards keep their words.
    const sameProject = normalizePermissionRequestChange(ADD);
    if (!sameProject.ok) {
      throw new Error(sameProject.reason);
    }
    expect(
      describePermissionRequestOutcome(
        { requester: "Nova", target: "Nova", self: true },
        sameProject.change,
        "approved",
      ),
    ).toContain("uses it in the list's order");
    const deniedOutcome = describePermissionRequestOutcome(
      { requester: "Nova", target: "Nova", self: true },
      parsed.change,
      "denied",
    );
    expect(deniedOutcome).not.toContain("Orion");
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

  it("carries a Mode 2 quota hold, 0 to 50 or null for the default, and says it in the card's words", () => {
    const off = normalizePermissionRequestChange({
      kind: "harness-binding",
      harness: "antigravity",
      harnessLabel: "Antigravity CLI",
      quotaHoldPercent: 0,
    });
    if (!off.ok || off.change.kind !== "harness-binding") {
      throw new Error(off.ok ? "wrong kind" : off.reason);
    }
    expect(off.change).toEqual({
      kind: "harness-binding",
      harness: "antigravity",
      harnessLabel: "Antigravity CLI",
      quotaHoldPercent: 0,
    });
    const who = { requester: "Nova", target: "Nova", self: true };
    expect(describePermissionRequest(who, off.change)).toContain("turn its quota hold off");

    const twenty = normalizePermissionRequestChange({
      kind: "harness-binding",
      harness: "antigravity",
      harnessLabel: "Antigravity CLI",
      quotaHoldPercent: 20,
    });
    if (!twenty.ok) {
      throw new Error(twenty.reason);
    }
    expect(describePermissionRequest(who, twenty.change)).toContain("20% quota left");

    const reset = normalizePermissionRequestChange({
      kind: "harness-binding",
      harness: "antigravity",
      harnessLabel: "Antigravity CLI",
      quotaHoldPercent: null,
    });
    if (!reset.ok) {
      throw new Error(reset.reason);
    }
    expect(reset.change).toMatchObject({ quotaHoldPercent: null });
    expect(describePermissionRequest(who, reset.change)).toContain("back on the default, 3% left");

    for (const bad of [-1, 51, 12.5, "10", true]) {
      expect(
        normalizePermissionRequestChange({
          kind: "harness-binding",
          harness: "antigravity",
          harnessLabel: "Antigravity CLI",
          quotaHoldPercent: bad,
        }),
      ).toMatchObject({ ok: false });
    }
    // A Mode 1 pool and a Mode 2 hold never ride one card.
    expect(
      normalizePermissionRequestChange({
        kind: "harness-binding",
        harness: "claude",
        harnessLabel: "Claude Code",
        poolId: "studio",
        quotaHoldPercent: 0,
      }),
    ).toMatchObject({ ok: false });
  });

  it("writes an approved quota hold, clears it on null, and refuses it for an endpoint-routed harness", async () => {
    const { applyHarnessBindingRequest } = await import("../gateway/harness-pool/request.js");
    let written: unknown;
    const deps = {
      readRecord: () => ({ accounts: [], quotaHoldPercent: 10 }),
      writeRecord: (_harness: string, record: unknown) => {
        written = record;
      },
    };
    applyHarnessBindingRequest(
      { kind: "harness-binding", harness: "antigravity", harnessLabel: "Antigravity CLI", quotaHoldPercent: 0 },
      deps,
    );
    expect(written).toMatchObject({ quotaHoldPercent: 0 });

    applyHarnessBindingRequest(
      { kind: "harness-binding", harness: "antigravity", harnessLabel: "Antigravity CLI", quotaHoldPercent: null },
      deps,
    );
    expect(written).not.toHaveProperty("quotaHoldPercent");

    written = undefined;
    expect(() =>
      applyHarnessBindingRequest(
        { kind: "harness-binding", harness: "claude", harnessLabel: "Claude Code", quotaHoldPercent: 0 },
        deps,
      ),
    ).toThrow(/does not use quotaHoldPercent/u);
    expect(written).toBeUndefined();
  });
});
