import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { KNOWN_PROVIDERS } from "../../agents/providers/known-providers.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { setProviderExtensionInstalledResolver } from "../../canon/provider-extension-installed.js";

// A harness list that holds an account behind a router and a direct one, with the router's switch. The pool, the walk
// and the switch are the real ones; the list and what is written to the session's row stand in.

const ROUTED = "anthropic:via:cliproxy:a1";
const DIRECT = "anthropic:direct";

vi.mock("./list-store.js", () => ({
  readHarnessPoolRecord: () => undefined,
  readHarnessPoolRecordStrict: () => ({ status: "absent" as const }),
  readHarnessPoolList: () =>
    [ROUTED, DIRECT].map((profileId) => ({
      profileId,
      provider: "anthropic",
      phrase: "in_your_plan",
      canBill: false,
      family: true,
    })),
  pluginFamilyReader: () => () => [],
}));
vi.mock("./limit-option.js", () => ({ readHarnessOnLimit: () => "fallover" }));
vi.mock("./session-pin.js", () => ({ recordSessionAccount: vi.fn(), clearSessionAccount: vi.fn() }));
vi.mock("./waiting.js", () => ({ recordSessionWaiting: vi.fn(), clearSessionWaiting: vi.fn() }));

const { createAccountWalk } = await import("../protocol-proxy-account-walk.js");
const { setHarnessPlacerForTests } = await import("./place.js");
const { openHarnessPool } = await import("./pool.js");
const { forgetStickyAccountsForTests } = await import("./sticky.js");

const key = { type: "api_key", provider: "anthropic", key: "fixture" }; // secret-scan-ok: test fixture
const on = { allowed: true, by: "operator", at: "2026-12-20T10:00:00.000Z" };
const store = {
  version: 1,
  profiles: {
    "cliproxy:default": { ...key, provider: "cliproxy" },
    [ROUTED]: {
      ...key,
      accountKind: "subscription",
      servedModels: [],
      servedKinds: ["chat"],
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref: "a1", label: "Router" },
    },
    [DIRECT]: key,
  },
  arcUse: { [ROUTED]: on, [DIRECT]: on },
} as unknown as AuthProfileStore;

function open(account?: string) {
  return openHarnessPool({
    apiKeyId: "ak_1",
    provider: "anthropic",
    caller: {
      keyId: "ak_1",
      sessionKey: "agent:coder:acp:one",
      harness: "claude",
      ...(account ? { accounts: { anthropic: account } } : {}),
    },
    store: () => store,
    personsOwnChat: true,
    turnContext: { unattended: false, outside: false },
  });
}

const walkOf = (pool: ReturnType<typeof open>) =>
  createAccountWalk({
    provider: "anthropic",
    model: { provider: "anthropic", api: "anthropic-messages", baseUrl: KNOWN_PROVIDERS.anthropic.baseUrl },
    modelId: "claude-sonnet-5-5",
    store,
    agentDir: "/test/agent",
    ...pool.walkOptions,
  });

describe("a harness list with an account behind a router", () => {
  let root = "";
  const flip = (enabled: boolean) =>
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled, discovery: false }, "operator");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pool-router-off-"));
    setProvidersDbPathForTests(join(root, "providers.db"));
    setProviderExtensionInstalledResolver(() => true);
    forgetStickyAccountsForTests();
    // Whichever the placer is offered first.
    setHarnessPlacerForTests(({ listed }) => listed[0]);
  });
  afterEach(() => {
    setHarnessPlacerForTests(undefined);
    forgetStickyAccountsForTests();
    setProviderExtensionInstalledResolver(undefined);
    setProvidersDbPathForTests(null);
    rmSync(root, { recursive: true, force: true });
  });

  it("places a new session on the direct account while the router is off", () => {
    flip(false);
    const pool = open();
    expect(pool.walkOptions).toMatchObject({ listed: [ROUTED, DIRECT], preferredProfile: DIRECT });
    expect(() => walkOf(pool)).not.toThrow();
  });

  it("places a new session behind the router while it is on", () => {
    flip(true);
    expect(open().walkOptions.preferredProfile).toBe(ROUTED);
  });

  it("keeps a session on the router's account and refuses it while the router is off", () => {
    flip(false);
    const pool = open(ROUTED);
    expect(pool.walkOptions.preferredProfile).toBe(ROUTED);
    expect(() => walkOf(pool)).toThrow(
      expect.objectContaining({
        status: 403,
        message: expect.stringContaining('Provider "cliproxy" is switched off.'),
      }),
    );
  });
});
