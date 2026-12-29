import { afterEach, describe, expect, it, vi } from "vitest";
import type { PermissionRequestHost } from "../permission-requests/registry.js";
import {
  type HarnessBindingRequestChange,
  type HarnessPoolRequestChange,
  UNRESOLVED_ACCOUNT_PROJECT,
} from "./permission-requests-harness-pool.js";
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
      "Nova asks to add the account OpenAI, which bills per use, to Claude Code's accounts, so that Claude Code can use it by itself in chats paid by a pool that has it",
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
    ["an account form it does not know", { accountForm: "wallet" }],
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

  it("accepts another project's plan account card and says whose it is and when it is used", () => {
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
    expect(asked).toBe(
      "Nova asks to add the account External Sign-In, which belongs to Orion, to Claude Code's accounts. Claude Code uses it only in chats paid by a pool that has it",
    );
    // Settlement outcomes sent back to the asking agent stay neutral and never leak the other project's name.
    const approvedOutcome = describePermissionRequestOutcome(
      { requester: "Nova", target: "Nova", self: true },
      parsed.change,
      "approved",
    );
    expect(approvedOutcome).toContain("another project");
    expect(approvedOutcome).not.toContain("Orion");
    // Not promised for every chat: only one paid by a pool that has the account uses it.
    expect(approvedOutcome).toContain("can use it only in chats paid by a pool that has it");
    expect(approvedOutcome).not.toContain("uses it in the list's order");
    const billingAsked = describePermissionRequest(
      { requester: "Nova", target: "Nova", self: true },
      { ...(parsed.change as HarnessPoolRequestChange), phrase: "pay_per_use" },
    );
    // The yes given here can count in a pool that has the key, so the card says it can be used there.
    expect(billingAsked).toBe(
      "Nova asks to add the account External Sign-In, which bills per use and belongs to Orion, to Claude Code's accounts, so that Claude Code can use it by itself in chats paid by a pool that has it",
    );
    // Same-project cards use the same pool-scoped wording, never the list's order.
    const sameProject = normalizePermissionRequestChange(ADD);
    if (!sameProject.ok) {
      throw new Error(sameProject.reason);
    }
    const sameApproved = describePermissionRequestOutcome(
      { requester: "Nova", target: "Nova", self: true },
      sameProject.change,
      "approved",
    );
    expect(sameApproved).toContain("can use it only in chats paid by a pool that has it; it bills per use");
    expect(sameApproved).not.toContain("in the list's order");
    const extraPlan = normalizePermissionRequestChange({ ...ADD, phrase: "plan_can_cost_extra" });
    if (!extraPlan.ok) {
      throw new Error(extraPlan.reason);
    }
    expect(describePermissionRequest({ requester: "Nova", target: "Nova", self: true }, extraPlan.change)).toBe(
      "Nova asks to add the account OpenAI, which is plan, can cost extra, to Claude Code's accounts, so that Claude Code can use it by itself in chats paid by a pool that has it",
    );
    expect(
      describePermissionRequestOutcome({ requester: "Nova", target: "Nova", self: true }, extraPlan.change, "approved"),
    ).toContain("can use it only in chats paid by a pool that has it; it is plan, can cost extra");
    const deniedOutcome = describePermissionRequestOutcome(
      { requester: "Nova", target: "Nova", self: true },
      parsed.change,
      "denied",
    );
    expect(deniedOutcome).not.toContain("Orion");
  });

  describe("for an account in no pool", () => {
    const parties = { requester: "Nova", target: "Nova", self: true };
    const read = (raw: Record<string, unknown>) => {
      const parsed = normalizePermissionRequestChange({
        ...ADD,
        code: "harness_pool_account_in_other_project",
        otherProject: UNRESOLVED_ACCOUNT_PROJECT,
        harnessProject: "Default Project",
        otherPoolIds: [],
        harnessPoolId: "default",
        ...raw,
      });
      if (!parsed.ok) {
        throw new Error(parsed.reason);
      }
      const words = {
        asked: describePermissionRequest(parties, parsed.change),
        approved: describePermissionRequestOutcome(parties, parsed.change, "approved"),
      };
      expect(`${words.asked} ${words.approved}`).not.toMatch(/unresolved|another project|never be used/);
      return words;
    };
    const SIGN_IN = {
      profileId: "google-antigravity:studio-pc",
      provider: "google-antigravity",
      label: "Studio PC",
      phrase: "in_your_plan",
      accountForm: "computer-sign-in",
    };

    it("says Arc can't tell its project, and that a pool offers only its own accounts", () => {
      const router = { profileId: "cliproxy:default", provider: "cliproxy", label: "Shop router" };
      const words = read({ ...router, accountForm: "router-connection" });
      expect(words.asked).toBe(
        "Nova asks to add the account Shop router, which bills per use, to Claude Code's accounts. Arc can't tell which project it belongs to, and a chat paid by a pool uses only the accounts in that pool",
      );
      expect(words.approved).toContain("a chat paid by a pool uses only the accounts in that pool; it bills per use");
      // A card with no form says the same: nothing is guessed from the ids.
      expect(read(router)).toEqual(words);
    });

    it("says a sign-in on a computer can be started on where the pool allows it, for its own harness", () => {
      const words = read({ ...SIGN_IN, harness: "antigravity", harnessLabel: "Antigravity CLI" });
      expect(words.asked).toBe(
        "Nova asks to add the sign-in Studio PC to Antigravity CLI's accounts. Chats can start on it where their account pool allows it",
      );
      expect(words.approved).toContain("chats can start on it where their account pool allows it");
    });

    it("says another harness can't use it", () => {
      const words = read(SIGN_IN);
      expect(words.asked).toBe(
        "Nova asks to add the sign-in Studio PC to Claude Code's accounts. Only Antigravity CLI runs on it, so Claude Code can't use it",
      );
      expect(words.approved).toContain("but not used. Only Antigravity CLI runs on it, so Claude Code can't use it");
    });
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
        quotaHoldPercent: 5,
      }),
    ).toMatchObject({ ok: false });
  });

  it("rejects defaultMachineId on new harness-binding cards and never shows it in card text", () => {
    for (const raw of [
      {
        kind: "harness-binding",
        harness: "antigravity",
        harnessLabel: "Antigravity CLI",
        defaultMachineId: "mac-studio",
      },
      { kind: "harness-binding", harness: "antigravity", harnessLabel: "Antigravity CLI", defaultMachineId: null },
      {
        kind: "harness-binding",
        harness: "antigravity",
        harnessLabel: "Antigravity CLI",
        defaultMachineId: "mac-studio",
        quotaHoldPercent: 5,
      },
    ]) {
      const result = normalizePermissionRequestChange(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toMatch(/no default computer/i);
        expect(result.reason).toMatch(/on the agent/i);
      }
    }

    const legacyShaped: HarnessBindingRequestChange = Object.assign(
      {
        kind: "harness-binding" as const,
        harness: "antigravity",
        harnessLabel: "Antigravity CLI",
        quotaHoldPercent: 5,
      },
      { defaultMachineId: "mac-studio" },
    );
    const who = { requester: "Nova", target: "Nova", self: true };
    const question = describePermissionRequest(who, legacyShaped);
    const outcome = describePermissionRequestOutcome(who, legacyShaped, "approved");
    expect(question).not.toMatch(/default machine|mac-studio/i);
    expect(question).toContain("5% quota left");
    expect(outcome).not.toMatch(/default machine|mac-studio/i);
  });

  it("ignores defaultMachineId when applying a legacy pending harness-binding change, applying the rest or resolving as a no-op", async () => {
    const { applyHarnessBindingRequest } = await import("../gateway/harness-pool/request.js");
    const writes: unknown[] = [];
    const deps = {
      readRecord: () => ({ accounts: [], defaultMachineId: "stored-node", quotaHoldPercent: 10 }),
      writeRecord: (_harness: string, record: unknown) => {
        writes.push(record);
      },
    };

    // Mixed legacy change: applies quotaHoldPercent only and preserves stored defaultMachineId untouched.
    const mixedLegacy: HarnessBindingRequestChange = Object.assign(
      {
        kind: "harness-binding" as const,
        harness: "antigravity",
        harnessLabel: "Antigravity CLI",
        quotaHoldPercent: 5,
      },
      { defaultMachineId: "mac-studio" },
    );
    const mixedResult = applyHarnessBindingRequest(mixedLegacy, deps);
    expect(mixedResult).toBeUndefined();
    expect(writes).toEqual([{ accounts: [], defaultMachineId: "stored-node", quotaHoldPercent: 5 }]);

    // Default-machine-only legacy change: writes nothing and returns a no-op with the plain reason.
    writes.length = 0;
    const onlyLegacy: HarnessBindingRequestChange = Object.assign(
      {
        kind: "harness-binding" as const,
        harness: "antigravity",
        harnessLabel: "Antigravity CLI",
      },
      { defaultMachineId: "mac-studio" },
    );
    const onlyResult = applyHarnessBindingRequest(onlyLegacy, deps);
    expect(writes).toEqual([]);
    expect(onlyResult).toMatchObject({
      outcomeData: {
        noOp: true,
        reason: expect.stringMatching(/no default computer/i),
      },
    });
  });

  describe("persisted pending harness-binding requests carrying defaultMachineId", () => {
    afterEach(async () => {
      const { resetPermissionRequestsForTests } = await import("../permission-requests/registry.js");
      resetPermissionRequestsForTests();
    });

    it("restores and resolves an old pending defaultMachineId-only request as a no-op without writing, and applies remaining fields when mixed", async () => {
      const { applyHarnessBindingRequest } = await import("../gateway/harness-pool/request.js");
      const {
        configurePermissionRequests,
        listPermissionRequests,
        resetPermissionRequestsForTests,
        resolvePermissionRequest,
        restorePendingPermissionRequests,
      } = await import("../permission-requests/registry.js");
      resetPermissionRequestsForTests();

      const now = Date.now();
      const storedRecords = new Map<string, Record<string, unknown>>([
        ["antigravity", { accounts: [], defaultMachineId: "existing-node", quotaHoldPercent: 10 }],
      ]);
      const writeSpy = vi.fn((harness: string, record: Record<string, unknown>) => {
        storedRecords.set(harness, record);
      });
      const deliverTurn = vi.fn<PermissionRequestHost["deliverTurn"]>(async () => {});
      let pendingSnapshot: unknown[] = [
        {
          id: "req-legacy-only",
          requesterId: "main",
          requesterName: "Main",
          targetId: "main",
          targetName: "Main",
          change: {
            kind: "harness-binding",
            harness: "antigravity",
            harnessLabel: "Antigravity CLI",
            defaultMachineId: "mac-studio",
          },
          question: "Main asks to change Antigravity CLI's binding to set its default machine to mac-studio",
          asked: "change Antigravity CLI's binding to set its default machine to mac-studio",
          sessionKey: "agent:main:main",
          status: "pending",
          createdAtMs: now - 10_000,
          expiresAtMs: now + 60_000,
        },
        {
          id: "req-legacy-mixed",
          requesterId: "main",
          requesterName: "Main",
          targetId: "main",
          targetName: "Main",
          change: {
            kind: "harness-binding",
            harness: "antigravity",
            harnessLabel: "Antigravity CLI",
            defaultMachineId: "mac-studio",
            quotaHoldPercent: 5,
          },
          question:
            "Main asks to change Antigravity CLI's binding to set its default machine to mac-studio and hold its starts at 5% quota left",
          asked:
            "change Antigravity CLI's binding to set its default machine to mac-studio and hold its starts at 5% quota left",
          sessionKey: "agent:main:main",
          status: "pending",
          createdAtMs: now - 10_000,
          expiresAtMs: now + 60_000,
        },
      ];

      configurePermissionRequests({
        describeAgent: async (id) => ({ id, name: "Main", sandboxed: false }),
        apply: async (record) => {
          if (record.change.kind === "harness-binding") {
            return applyHarnessBindingRequest(record.change, {
              readRecord: (harness) => storedRecords.get(harness) as never,
              writeRecord: (harness, next) => writeSpy(harness, next as unknown as Record<string, unknown>),
            });
          }
          return undefined;
        },
        appendPassive: async () => {},
        deliverTurn,
        store: {
          load: () => pendingSnapshot as never,
          save: (next) => {
            pendingSnapshot = [...next];
          },
        },
      });

      const restored = await restorePendingPermissionRequests(now);
      expect(restored).toEqual({ restored: 2, expired: 0 });

      const listed = listPermissionRequests({ status: "pending" });
      for (const req of listed) {
        expect(req.question).not.toMatch(/default machine|mac-studio/i);
        expect(req.asked).not.toMatch(/default machine|mac-studio/i);
        expect(req.change).not.toHaveProperty("defaultMachineId");
      }

      // 1. Default-machine-only pending request resolves as a no-op and writes nothing.
      const onlyApproved = await resolvePermissionRequest({
        id: "req-legacy-only",
        decision: "approve",
        resolvedBy: "operator",
      });
      expect(onlyApproved.ok).toBe(true);
      expect(writeSpy).not.toHaveBeenCalled();
      expect(storedRecords.get("antigravity")).toEqual({
        accounts: [],
        defaultMachineId: "existing-node",
        quotaHoldPercent: 10,
      });
      expect(deliverTurn).toHaveBeenCalledTimes(1);
      const onlyTurn = deliverTurn.mock.calls[0]?.[0];
      expect(onlyTurn).toBeDefined();
      expect(onlyTurn?.input.text).toMatch(/nothing changed/i);
      expect(onlyTurn?.input.text).toMatch(/no default computer/i);
      expect(onlyTurn?.input.text).toMatch(/on the agent/i);
      expect(onlyTurn?.input.data).toMatchObject({ noOp: true });

      // 2. Mixed pending request applies only quotaHoldPercent and leaves existing defaultMachineId untouched.
      const mixedApproved = await resolvePermissionRequest({
        id: "req-legacy-mixed",
        decision: "approve",
        resolvedBy: "operator",
      });
      expect(mixedApproved.ok).toBe(true);
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(storedRecords.get("antigravity")).toEqual({
        accounts: [],
        defaultMachineId: "existing-node",
        quotaHoldPercent: 5,
      });
    });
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
