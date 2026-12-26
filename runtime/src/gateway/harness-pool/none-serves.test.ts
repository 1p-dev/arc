import type { Api, Model } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { accountsStandingFor, noneServesAnswer } from "./none-serves.js";
import type { HarnessPool } from "./pool.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/providers.runtime.js")>()),
  resolvePluginProviders: () => [],
}));

const HOUR = 3_600_000;
const SIGN_IN = { type: "oauth", provider: "xai", access: "a", refresh: "r", expires: Date.now() + HOUR } as const;
const KEY = { type: "api_key", provider: "xai", key: "k" } as const; // secret-scan-ok: test fixture
const model = { provider: "xai", id: "grok", api: "openai-completions" } as Model<Api>;

const standing = (
  profiles: AuthProfileStore["profiles"],
  held: Partial<HarnessPool["walkOptions"]> = {},
  usageStats?: AuthProfileStore["usageStats"],
) =>
  accountsStandingFor({
    pool: {
      store: { version: 1, profiles, ...(usageStats ? { usageStats } : {}) },
      walkOptions: { probeStatedRest: false, listed: Object.keys(profiles), ...held },
    } as HarnessPool,
    model,
  });

it("counts no sign-in where the endpoint can carry only a key to the model", () => {
  expect(standing({ "xai:sign-in": SIGN_IN })).toBe("none");
  expect(standing({ "xai:sign-in": SIGN_IN, "xai:key": KEY })).toBe("ready");
});

it("tells accounts that only rest from none, and counts only those the request is held to", () => {
  const resting = { "xai:key": { cooldownUntil: Date.now() + HOUR } };
  expect(standing({ "xai:key": KEY }, {}, resting)).toBe("resting");
  expect(standing({ "xai:key": KEY, "xai:other": KEY }, { holdTo: "xai:key" }, resting)).toBe("resting");
});

it("offers an account used only when picked only where the endpoint can carry it to the model", () => {
  const said = (over: Partial<HarnessPool>) =>
    noneServesAnswer(model, { keptForPick: true, walkOptions: { probeStatedRest: false }, ...over } as HarnessPool);
  expect(said({})).toContain("One could, but it's used only when picked.");
  expect(said({ keptSignInsOnly: true })).toContain("No account in this harness's list can serve xAI models now.");
});
