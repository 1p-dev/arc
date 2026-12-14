import { describe, expect, it } from "vitest";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import { harnessSignIn } from "../harnesses/sign-in.js";
import { accountAgentUse, agentsMayUseAccount, setAccountAgentUse } from "./agent-use.js";
import { coerceAgentUse } from "./store.js";
import type { AuthProfileStore } from "./types.js";

// Each sign-in account's "Let my agents use it" switch (A-1127-11): missing means the provider's own default (its
// catalogue file, else its harness's sign-in hook, else on), and a setting records who set it and when.

// Reworded 14 Dec 2026 for Google's 30 Nov terms rewrite (T-1214).
const ANTIGRAVITY_NOTE =
  "Your agents can hand Antigravity work: Arc runs Google's own unmodified Antigravity agent on your computer, which Google's terms (30 Nov 2026) allow. Keep it to your own plan and your own use: don't share one plan between several people.";

const AT = Date.parse("2026-11-27T10:00:00.000Z");

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "kimi:plan": { type: "oauth", provider: "kimi", expires: 0 },
      "anthropic:max": { type: "oauth", provider: "anthropic", expires: 0 },
      "anthropic:key": { type: "api_key", provider: "anthropic" },
      "someone-new:plan": { type: "token", provider: "someone-new" },
      "google-antigravity:node-1": {
        type: "machine",
        provider: "google-antigravity",
        nodeId: "node-1",
        status: "signed-in",
        statusAt: 1,
      },
    },
  };
}

describe("an account's agent-use switch, as the store holds it", () => {
  it("missing means the provider's default: the bundled catalogue's for Kimi, Claude and Antigravity", () => {
    const held = store();
    expect(accountAgentUse(held, "kimi:plan")).toEqual({
      allowed: false,
      default: "off",
      note: "Kimi's plan is for your own interactive use. If your agents hand it work, Kimi may limit or close access on this account.",
    });
    expect(accountAgentUse(held, "anthropic:max")).toEqual({ allowed: true, default: "on" });
    expect(accountAgentUse(held, "google-antigravity:node-1")).toEqual({
      allowed: true,
      default: "on",
      note: ANTIGRAVITY_NOTE,
      noteLinks: {
        label: "Google's answers",
        urls: ["https://discuss.ai.google.dev/t/197826", "https://discuss.ai.google.dev/t/200697"],
      },
    });
    // A provider neither the catalogue nor a hook speaks for: on, as before the switch.
    expect(accountAgentUse(held, "someone-new:plan")).toEqual({ allowed: true, default: "on" });
  });

  it("Antigravity's note is the approved one, word for word, and comes from the catalogue", () => {
    expect(curatedProviderAccount("google-antigravity")?.agentUseNote).toBe(ANTIGRAVITY_NOTE);
  });

  it("Antigravity's sign-in hook is only the fail-safe: off, with no note", () => {
    // What applies when the catalogue in hand says nothing of the switch (agent-use.merge.test.ts merges the two).
    expect(harnessSignIn("antigravity")?.agentUseSwitch).toEqual({ default: "off" });
  });

  it("a key has no switch, and agents may use it", () => {
    expect(accountAgentUse(store(), "anthropic:key")).toBeUndefined();
    expect(agentsMayUseAccount(store(), "anthropic:key")).toBe(true);
  });

  it("a setting wins over the default", () => {
    const held = {
      ...store(),
      agentUse: { "kimi:plan": { allowed: true, by: "operator", at: "2026-11-27T10:00:00.000Z" } },
    };
    expect(agentsMayUseAccount(held, "kimi:plan")).toBe(true);
    expect(accountAgentUse(held, "kimi:plan")?.setting).toEqual({
      allowed: true,
      by: "operator",
      at: "2026-11-27T10:00:00.000Z",
    });
  });

  it("Antigravity defaults on and an explicit customer off setting stays off (T-1214)", () => {
    const held = store();
    expect(accountAgentUse(held, "google-antigravity:node-1")).toMatchObject({
      allowed: true,
      default: "on",
    });
    expect(agentsMayUseAccount(held, "google-antigravity:node-1")).toBe(true);

    const customerOff: AuthProfileStore = {
      ...held,
      agentUse: {
        "google-antigravity:node-1": { allowed: false, by: "operator", at: "2026-12-14T22:15:00.000Z" },
      },
    };
    expect(accountAgentUse(customerOff, "google-antigravity:node-1")).toMatchObject({
      allowed: false,
      default: "on",
      setting: { allowed: false, by: "operator", at: "2026-12-14T22:15:00.000Z" },
    });
    expect(agentsMayUseAccount(customerOff, "google-antigravity:node-1")).toBe(false);
  });

  it("a malformed stored setting is dropped at load, so the default applies", () => {
    expect(
      coerceAgentUse({
        "kimi:plan": { allowed: "yes", by: "operator", at: "2026-11-27T10:00:00.000Z" },
        "anthropic:max": { allowed: false, by: "operator", at: "2026-11-27T10:00:00.000Z" },
      }),
    ).toEqual({ "anthropic:max": { allowed: false, by: "operator", at: "2026-11-27T10:00:00.000Z" } });
    expect(coerceAgentUse([])).toBeUndefined();
  });
});

describe("setting an account's switch", () => {
  const fakeUpdate = (held: AuthProfileStore) =>
    (async ({ updater }: { updater: (store: AuthProfileStore) => boolean | Promise<boolean> }) =>
      (await updater(held)) ? held : null) as unknown as NonNullable<
      Parameters<typeof setAccountAgentUse>[1]
    >["update"];

  it("records who set it and when", async () => {
    const held = store();
    const written = await setAccountAgentUse(
      { profileId: "google-antigravity:node-1", allowed: true, by: "operator", now: AT },
      { update: fakeUpdate(held) },
    );
    expect(written).toEqual({ ok: true, setting: { allowed: true, by: "operator", at: "2026-11-27T10:00:00.000Z" } });
    expect(held.agentUse?.["google-antigravity:node-1"]).toEqual({
      allowed: true,
      by: "operator",
      at: "2026-11-27T10:00:00.000Z",
    });
    expect(agentsMayUseAccount(held, "google-antigravity:node-1")).toBe(true);
  });

  it("refuses an account that is not there, and a key, writing nothing", async () => {
    const held = store();
    expect(
      await setAccountAgentUse({ profileId: "nobody:x", allowed: true, by: "operator" }, { update: fakeUpdate(held) }),
    ).toEqual({ ok: false, error: "unknown_account" });
    expect(
      await setAccountAgentUse(
        { profileId: "anthropic:key", allowed: false, by: "operator" },
        { update: fakeUpdate(held) },
      ),
    ).toEqual({ ok: false, error: "no_switch" });
    expect(held.agentUse).toBeUndefined();
  });

  it("a routed :via: Antigravity subscription reads its upstream's default and note, as the machine sign-in does (T-1206)", () => {
    const routedSubscription = {
      type: "api_key" as const,
      provider: "google-antigravity",
      accountKind: "subscription" as const,
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a8",
        ref: "auth-a8",
        label: "CLIProxyAPI",
      },
    };
    const routedApiKey = {
      type: "api_key" as const,
      provider: "google-antigravity",
      accountKind: "api" as const,
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a9",
        ref: "auth-a9",
        label: "CLIProxyAPI",
      },
    };
    const routedKimiSubscription = {
      type: "api_key" as const,
      provider: "kimi",
      accountKind: "subscription" as const,
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a10",
        ref: "auth-a10",
        label: "CLIProxyAPI",
      },
    };
    const held: AuthProfileStore = {
      ...store(),
      profiles: {
        ...store().profiles,
        "google-antigravity:via:cliproxy:a8": routedSubscription,
        "google-antigravity:via:cliproxy:a9": routedApiKey,
        "kimi:via:cliproxy:a10": routedKimiSubscription,
      },
    };

    // Mode 2 machine-held sign-in follows its catalogue on-by-default switch (T-1214).
    expect(accountAgentUse(held, "google-antigravity:node-1")?.allowed).toBe(true);
    expect(accountAgentUse(held, "google-antigravity:node-1")?.default).toBe("on");

    // Routed :via: google-antigravity subscription reads its upstream's default and note: Google's terms bind the
    // subscription however it is driven (Use in Arc, T-1206; default flipped on in T-1214).
    expect(accountAgentUse(held, "google-antigravity:via:cliproxy:a8")).toEqual({
      allowed: true,
      default: "on",
      note: ANTIGRAVITY_NOTE,
      noteLinks: {
        label: "Google's answers",
        urls: ["https://discuss.ai.google.dev/t/197826", "https://discuss.ai.google.dev/t/200697"],
      },
    });
    expect(agentsMayUseAccount(held, "google-antigravity:via:cliproxy:a8")).toBe(true);

    // An operator's on keeps the copy on.
    const operatorOn: AuthProfileStore = {
      ...held,
      agentUse: {
        "google-antigravity:via:cliproxy:a8": { allowed: true, by: "operator", at: "2026-12-03T22:00:00.000Z" },
      },
    };
    expect(agentsMayUseAccount(operatorOn, "google-antigravity:via:cliproxy:a8")).toBe(true);

    // Operator setting on a routed :via: subscription is respected.
    const operatorOff: AuthProfileStore = {
      ...held,
      agentUse: {
        "google-antigravity:via:cliproxy:a8": { allowed: false, by: "operator", at: "2026-12-03T22:00:00.000Z" },
      },
    };
    expect(agentsMayUseAccount(operatorOff, "google-antigravity:via:cliproxy:a8")).toBe(false);

    // Routed :via: API key has no sign-in switch and is usable by agents.
    expect(accountAgentUse(held, "google-antigravity:via:cliproxy:a9")).toBeUndefined();
    expect(agentsMayUseAccount(held, "google-antigravity:via:cliproxy:a9")).toBe(true);

    // Non-machine-sign-in provider routed :via: subscription still follows its provider default.
    expect(accountAgentUse(held, "kimi:via:cliproxy:a10")?.default).toBe("off");
    expect(agentsMayUseAccount(held, "kimi:via:cliproxy:a10")).toBe(false);
  });
});
