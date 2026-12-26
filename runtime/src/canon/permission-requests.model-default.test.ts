/**
 * A `model-default` request: an agent asks the operator to change one of the
 * instance's model defaults (the models tool raises it). It is about the
 * instance, not an agent, so it reads "make X the default speech model" and
 * its answer says what the instance now uses. Fixture names only.
 */
import { describe, expect, it } from "vitest";
import {
  MODEL_DEFAULT_SETTINGS,
  MODEL_DEFAULT_SETTING_PHRASES,
  PERMISSION_REQUEST_KINDS,
  PERMISSION_TOOL_REQUEST_KINDS,
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindFitsTarget,
  permissionRequestKindIsInstanceWide,
  type PermissionRequestChange,
} from "./permission-requests.js";

const nova = { requester: "Nova", target: "Nova", self: true };

const speech = {
  kind: "model-default",
  setting: "speech",
  provider: "player-one-fixture-voice",
  model: "fixture-speech-fast",
  label: "Fixture Voice Speech Fast",
} as const;

describe("a model-default request", () => {
  it("is a kind the registry knows, and not one the permission_request tool asks for", () => {
    expect(PERMISSION_REQUEST_KINDS).toContain("model-default");
    expect(PERMISSION_TOOL_REQUEST_KINDS).not.toContain("model-default");
    expect(PERMISSION_TOOL_REQUEST_KINDS).toEqual(["mode", "tools", "workspaces", "sandbox-admin"]);
  });

  it("names a phrase for every setting", () => {
    expect(Object.keys(MODEL_DEFAULT_SETTING_PHRASES).toSorted()).toEqual([...MODEL_DEFAULT_SETTINGS].toSorted());
  });

  it("is the instance's, so it fits any agent that is not sandboxed and has no target of its own", () => {
    expect(permissionRequestKindFitsTarget("model-default", false)).toBe(true);
    expect(permissionRequestKindFitsTarget("model-default", true)).toBe(false);
    expect(permissionRequestKindIsInstanceWide("model-default")).toBe(true);
    expect(permissionRequestKindIsInstanceWide("mode")).toBe(false);
  });

  it("takes a setting, a provider, a model id with a slash or a colon, a label, and an effort for the picks only", () => {
    expect(normalizePermissionRequestChange(speech)).toEqual({ ok: true, change: speech });
    const cheap = {
      kind: "model-default",
      setting: "cheap",
      provider: "player-one-fixture-host",
      model: "hf:fixture-org/fixture-model",
      label: "Fixture Host Model",
      effort: "low",
    };
    expect(normalizePermissionRequestChange(cheap)).toEqual({ ok: true, change: cheap });
  });

  it("keeps the kind of account the job would run on, for the card, and drops one it does not know", () => {
    for (const accountKind of ["api", "subscription", "included"] as const) {
      expect(normalizePermissionRequestChange({ ...speech, accountKind })).toEqual({
        ok: true,
        change: { ...speech, accountKind },
      });
    }
    expect(normalizePermissionRequestChange({ ...speech, accountKind: "free" })).toEqual({ ok: true, change: speech });
  });

  it.each([
    [{ ...speech, setting: "video" }, "setting must be one of"],
    [{ ...speech, model: "two words" }, "catalogue provider id and model id"],
    [{ ...speech, provider: "" }, "catalogue provider id and model id"],
    [{ ...speech, label: "" }, "one short line"],
    [{ ...speech, label: "line one\nline two" }, "one short line"],
    [{ ...speech, effort: "low" }, "only the cheap and fast picks"],
    [{ ...speech, setting: "fast", effort: "LOW!" }, "effort is an effort level"],
  ])("refuses %j", (input, reason) => {
    const result = normalizePermissionRequestChange(input);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toContain(reason);
  });

  it("asks to make the model the default, and says the memory index is rebuilt for an embedding model", () => {
    expect(describePermissionRequest(nova, speech)).toBe(
      "Nova asks to make Fixture Voice Speech Fast the default speech model",
    );
    const fast: PermissionRequestChange = {
      kind: "model-default",
      setting: "fast",
      provider: "player-one-fixture-host",
      model: "fixture-mini",
      label: "Fixture Mini",
      effort: "low",
    };
    expect(describePermissionRequest(nova, fast)).toBe(
      "Nova asks to make Fixture Mini at low the fast model for background jobs",
    );
    expect(describePermissionRequest(nova, { ...speech, setting: "embedding" })).toBe(
      "Nova asks to make Fixture Voice Speech Fast the embedding model, which rebuilds a search index built on another model: every file is embedded again, the provider is billed, and search is blind until it finishes",
    );
  });

  it("answers with what the instance now uses, or that nothing changed", () => {
    expect(describePermissionRequestOutcome(nova, speech, "approved")).toBe(
      "The operator approved your request: Fixture Voice Speech Fast is now the default speech model. Continue the task.",
    );
    expect(describePermissionRequestOutcome(nova, speech, "denied")).toBe(
      "The operator said no to making Fixture Voice Speech Fast the default speech model. Nothing changed. Continue the task without it.",
    );
    expect(describePermissionRequestOutcome(nova, speech, "expired")).toContain(
      "Nobody answered the request to make Fixture Voice Speech Fast the default speech model in time",
    );
  });

  it("asks for a chat route that puts a row that bills per use ahead of the plan, carrying the chain it writes", () => {
    const route: PermissionRequestChange = {
      kind: "model-default",
      setting: "chat-route",
      provider: "player-one-fixture-key",
      model: "fixture-pro",
      label: "Fixture Pro",
      accountKind: "api",
      route: { target: "agent:helper", models: ["player-one-fixture-key/fixture-pro[high]", "fixture-plan/fixture-a"] },
    };
    expect(normalizePermissionRequestChange(route)).toEqual({ ok: true, change: route });
    expect(describePermissionRequest(nova, route)).toBe(
      "Nova asks to put Fixture Pro, which bills per use, ahead of the models in your plan in agent helper's chat route, so that it reads player-one-fixture-key/fixture-pro[high], fixture-plan/fixture-a",
    );
    expect(describePermissionRequestOutcome(nova, route, "approved")).toBe(
      "The operator approved your request: agent helper's chat route now tries Fixture Pro before the models in your plan. Continue the task.",
    );
    expect(describePermissionRequestOutcome(nova, route, "denied")).toContain("Nothing changed");
  });

  it("asks for a provider order that puts a provider billing per use ahead of the plan's, carrying the order it writes", () => {
    const order: PermissionRequestChange = {
      kind: "model-default",
      setting: "provider-order",
      provider: "player-one-fixture-key",
      model: "player-one-fixture-key",
      label: "Fixture Key",
      accountKind: "api",
      order: ["player-one-fixture-key", "fixture-plan"],
    };
    expect(normalizePermissionRequestChange(order)).toEqual({ ok: true, change: order });
    expect(describePermissionRequest(nova, order)).toBe(
      "Nova asks to put Fixture Key, which bills per use, ahead of the providers in your plan in the provider order, so that it reads player-one-fixture-key, fixture-plan",
    );
    expect(describePermissionRequestOutcome(nova, order, "approved")).toBe(
      "The operator approved your request: the provider order now puts Fixture Key before the providers in your plan. Continue the task.",
    );
    expect(describePermissionRequestOutcome(nova, order, "denied")).toContain("Nothing changed");
    // A clear asks too: the implicit default then leads with its own preferred providers, whatever they bill.
    const clear = { ...order, order: [] };
    expect(normalizePermissionRequestChange(clear)).toEqual({ ok: true, change: clear });
    expect(describePermissionRequest(nova, clear)).toBe(
      "Nova asks to clear the provider order, which puts Fixture Key, which bills per use, ahead of the providers in your plan",
    );
    for (const bad of [undefined, ["a b"], Array.from({ length: 51 }, (_, index) => `p${index}`)]) {
      expect(normalizePermissionRequestChange({ ...order, order: bad }).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(normalizePermissionRequestChange({ ...order, model: "fixture-pro" }).ok).toBe(false);
  });

  it("asks for a harness's accounts in an order that puts one that can bill ahead, carrying the list it writes", () => {
    const order: PermissionRequestChange = {
      kind: "model-default",
      setting: "harness-order",
      provider: "anthropic",
      model: "anthropic",
      label: "Work key",
      harness: "claude",
      harnessLabel: "Claude Code",
      accounts: [
        { profileId: "anthropic:key", label: "Work key", phrase: "pay_per_use" },
        { profileId: "anthropic:plan", label: "Plan", phrase: "in_your_plan" },
      ],
      before: ["anthropic:plan", "anthropic:key"],
    };
    expect(normalizePermissionRequestChange(order)).toEqual({ ok: true, change: order });
    expect(describePermissionRequest(nova, order)).toBe(
      "Nova asks to change the order of Claude Code's own account list to Work key, Plan. This puts Work key, which can add to your bill, ahead of accounts that can't. Chats that use an account pool aren't affected",
    );
    expect(describePermissionRequestOutcome(nova, order, "approved")).toContain(
      "Claude Code's own account list is now in the order you asked for",
    );
    expect(describePermissionRequestOutcome(nova, order, "denied")).toContain("Nothing changed");
    for (const bad of [
      { accounts: [order.accounts[0]] },
      { accounts: [order.accounts[0], order.accounts[0]] },
      { before: ["anthropic:plan"] },
      { before: ["anthropic:plan", "anthropic:other"] },
      { harness: "Claude Code" },
      { model: "openai" },
    ]) {
      expect(normalizePermissionRequestChange({ ...order, ...bad }).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("refuses a chat route with no route, a target it does not know, or a chain it cannot write", () => {
    const base = {
      kind: "model-default",
      setting: "chat-route",
      provider: "player-one-fixture-key",
      model: "fixture-pro",
      label: "Fixture Pro",
    };
    for (const route of [
      undefined,
      { target: "everywhere", models: ["a/b"] },
      { target: "default", models: [] },
      { target: "default", models: ["a/b c"] },
      { target: "default", models: Array.from({ length: 21 }, (_, index) => `a/m${index}`) },
    ]) {
      expect(normalizePermissionRequestChange({ ...base, route }).ok, JSON.stringify(route)).toBe(false);
    }
  });
});
