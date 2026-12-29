import { describe, expect, it } from "vitest";
import { accountPlanMetadata } from "../../canon/account-plan.js";
import { playerOnePlanProfileId } from "../../canon/player-one-plans.js";
import { yesRecord } from "../auth-profiles/account-yes.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  hasStoredPlayerOneTrial,
  newAccountEndsTrialOnConnect,
  type OwnChatContext,
  reconnectAccountEndsTrial,
} from "./player-one-plans-own-chat.js";

const NOW = Date.UTC(2026, 11, 25, 15, 30, 0);
const TRIAL = playerOnePlanProfileId("free-trial", "free-trial");
const PAID = playerOnePlanProfileId("paid-1", "paid");

const ctx = (switchedOff: string[] = []): OwnChatContext => ({
  switchedOffProviders: new Set(switchedOff),
  getProvider: () => undefined,
  now: NOW,
});

function storeWith(profileIds: string[], extra?: Partial<AuthProfileStore>): AuthProfileStore {
  const profiles: AuthProfileStore["profiles"] = {};
  for (const id of profileIds) {
    const provider = id.split(":")[0] ?? id;
    profiles[id] = {
      type: "api_key",
      provider,
      key: "sk-fixture", // secret-scan-ok: inert fixture
      metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: id.split(":plan-")[1] ?? "id" },
    };
  }
  return { version: 1, profiles, ...extra };
}

describe("newAccountEndsTrialOnConnect shares the own-chat rule", () => {
  it("returns false for every way when no free trial is stored, including a paid-plan-only install", () => {
    for (const store of [storeWith([]), storeWith([PAID])]) {
      expect(hasStoredPlayerOneTrial(store)).toBe(false);
      expect(newAccountEndsTrialOnConnect(store, { provider: "anthropic", signIn: true }, ctx())).toBe(false);
      expect(newAccountEndsTrialOnConnect(store, { provider: "kimi", signIn: false }, ctx())).toBe(false);
      expect(newAccountEndsTrialOnConnect(store, { provider: "synthetic", signIn: false, onPlan: true }, ctx())).toBe(
        false,
      );
    }
  });

  it("matches what connect really does beside a stored free trial, with or without accountYesSince", () => {
    for (const store of [storeWith([TRIAL]), storeWith([TRIAL], { accountYesSince: NOW - 10_000 })]) {
      expect(hasStoredPlayerOneTrial(store)).toBe(true);

      // Browser sign-ins (OAuth) become routable for chat immediately -> end trial on connect.
      expect(newAccountEndsTrialOnConnect(store, { provider: "anthropic", signIn: true }, ctx())).toBe(true);
      expect(newAccountEndsTrialOnConnect(store, { provider: "openai-codex", signIn: true }, ctx())).toBe(true);
      expect(newAccountEndsTrialOnConnect(store, { provider: "github-copilot", signIn: true }, ctx())).toBe(true);

      // Pay-per-use API keys are held by holdBillingUses until the Used for last step -> do not end trial on connect.
      expect(newAccountEndsTrialOnConnect(store, { provider: "anthropic", signIn: false }, ctx())).toBe(false);
      expect(newAccountEndsTrialOnConnect(store, { provider: "openai", signIn: false }, ctx())).toBe(false);
      expect(newAccountEndsTrialOnConnect(store, { provider: "custom", signIn: false }, ctx())).toBe(false);
      expect(newAccountEndsTrialOnConnect(store, { provider: "cliproxy", signIn: false }, ctx())).toBe(false);

      // Flat-rate plan keys (plan: "always") are routable immediately -> end trial on connect.
      expect(newAccountEndsTrialOnConnect(store, { provider: "kimi", signIn: false }, ctx())).toBe(true);
      expect(newAccountEndsTrialOnConnect(store, { provider: "github-copilot", signIn: false }, ctx())).toBe(true);

      // Providers with an accountPlan switch follow the switch: off -> held (false); on -> routable (true).
      expect(newAccountEndsTrialOnConnect(store, { provider: "synthetic", signIn: false, onPlan: false }, ctx())).toBe(
        false,
      );
      expect(newAccountEndsTrialOnConnect(store, { provider: "synthetic", signIn: false, onPlan: true }, ctx())).toBe(
        true,
      );
      // planUnlessDeclined (cloud-ollama): declined (onPlan: false) -> held (false); kept on (onPlan: true) -> ends trial.
      expect(
        newAccountEndsTrialOnConnect(store, { provider: "cloud-ollama", signIn: false, onPlan: false }, ctx()),
      ).toBe(false);
      expect(
        newAccountEndsTrialOnConnect(store, { provider: "cloud-ollama", signIn: false, onPlan: true }, ctx()),
      ).toBe(true);

      // Non-chat providers (image-only / judgement-only) never end the trial, including under assumeTrialStored.
      expect(newAccountEndsTrialOnConnect(store, { provider: "fal", signIn: false }, ctx())).toBe(false);
      expect(newAccountEndsTrialOnConnect(store, { provider: "typesafe", signIn: false }, ctx())).toBe(false);
      expect(
        newAccountEndsTrialOnConnect(
          { version: 1, profiles: {} },
          { provider: "fal", signIn: false, assumeTrialStored: true },
          ctx(),
        ),
      ).toBe(false);
      expect(
        newAccountEndsTrialOnConnect(
          { version: 1, profiles: {} },
          { provider: "typesafe", signIn: true, assumeTrialStored: true },
          ctx(),
        ),
      ).toBe(false);

      // A provider the operator switched off stays off on connect and never ends the trial.
      expect(newAccountEndsTrialOnConnect(store, { provider: "kimi", signIn: false }, ctx(["kimi"]))).toBe(false);
      expect(newAccountEndsTrialOnConnect(store, { provider: "anthropic", signIn: true }, ctx(["anthropic"]))).toBe(
        false,
      );
    }
  });
});

describe("reconnectAccountEndsTrial mirrors providers.connect lifting operatorDisabled", () => {
  it("detects turned-off own keys that become routable on reconnect and ignores routable or chat-off keys", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [TRIAL]: {
          type: "api_key",
          provider: "player-one-trial",
          key: "sk-trial", // secret-scan-ok: inert fixture
          metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: "free-trial" },
        },
        "kimi:off": { type: "api_key", provider: "kimi", key: "sk-kimi-1" }, // secret-scan-ok: inert fixture
        "kimi:on": { type: "api_key", provider: "kimi", key: "sk-kimi-2" }, // secret-scan-ok: inert fixture
        "openai:chat-on-off": { type: "api_key", provider: "openai", key: "sk-oa-1" }, // secret-scan-ok: inert fixture
        "openai:chat-off-off": { type: "api_key", provider: "openai", key: "sk-oa-2" }, // secret-scan-ok: inert fixture
        "synthetic:declined-off": {
          type: "api_key",
          provider: "synthetic",
          key: "sk-syn-1", // secret-scan-ok: inert fixture
          metadata: accountPlanMetadata(false),
        },
        "synthetic:plan-off": {
          type: "api_key",
          provider: "synthetic",
          key: "sk-syn-2", // secret-scan-ok: inert fixture
          metadata: accountPlanMetadata(true),
        },
      },
      operatorDisabled: {
        "kimi:off": { setAt: NOW - 5_000 },
        "openai:chat-on-off": { setAt: NOW - 5_000 },
        "openai:chat-off-off": { setAt: NOW - 5_000 },
        "synthetic:declined-off": { setAt: NOW - 5_000 },
        "synthetic:plan-off": { setAt: NOW - 5_000 },
      },
      accountYesSince: NOW - 100_000,
      accountPlace: {
        "openai:chat-on-off": "routable",
        "openai:chat-off-off": "not_routable",
        "synthetic:declined-off": "not_routable",
      },
      accountYes: {
        "openai:chat-on-off": { chat: yesRecord({ via: "page", now: NOW - 20_000 }, "pay_per_use") },
      },
    };

    expect(reconnectAccountEndsTrial(store, "kimi:off", {}, ctx())).toBe(true);
    expect(reconnectAccountEndsTrial(store, "kimi:off", {}, ctx(["kimi"]))).toBe(false);
    expect(reconnectAccountEndsTrial(store, "kimi:on", {}, ctx())).toBe(false);
    expect(reconnectAccountEndsTrial(store, "openai:chat-on-off", {}, ctx())).toBe(true);
    expect(reconnectAccountEndsTrial(store, "openai:chat-off-off", {}, ctx())).toBe(false);
    // Saved plan "off" with chat off stays off under planCorrectionOnConnect even if switched on.
    expect(reconnectAccountEndsTrial(store, "synthetic:declined-off", { onPlan: true }, ctx())).toBe(false);
    // Saved plan "on" turned off ends trial if kept on, not if switched off to pay-per-use.
    expect(reconnectAccountEndsTrial(store, "synthetic:plan-off", { onPlan: true }, ctx())).toBe(true);
    expect(reconnectAccountEndsTrial(store, "synthetic:plan-off", { onPlan: false }, ctx())).toBe(false);
  });
});
