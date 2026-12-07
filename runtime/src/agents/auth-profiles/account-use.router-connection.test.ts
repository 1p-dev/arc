import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withAccountUses } from "../../gateway/server-methods/onboard-account-use.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { accountUsableInArc, isRouterConnectionAccount } from "./account-use-refusal.js";
import { accountUse, carriesAccountUseSwitch, setAccountUse } from "./account-use.js";
import type { OnboardStatus } from "./onboard-status.js";
import { resolveAuthProfileOrder } from "./order.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

// Use in Arc (T-1206, the lead's call on #1020): a router connection carries no Use in Arc switch. Arc's calls go out
// on its copies, each with its own switch, so a switch on the connection could only say "off" while they kept serving.

const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };
const AT = "2026-12-07T00:00:00.000Z";

function copy(ref: string): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: "test-router-client-key", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    servedModels: ["claude-opus-5-5"],
    servedKinds: ["chat"],
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: ref, ref, label: "CLIProxyAPI" },
  };
}

function store(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "test-router-client-key" }, // secret-scan-ok
      "anthropic:via:cliproxy:c1": copy("c1"),
      "anthropic:via:cliproxy:c2": copy("c2"),
    },
    ...extra,
  };
}

describe("a router connection has no Use in Arc switch", () => {
  beforeEach(() => {
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic" as never, displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "err",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
  });

  it("is known by the copies that name it, and only it", () => {
    const held = store();
    expect(isRouterConnectionAccount(held, "cliproxy:default")).toBe(true);
    expect(isRouterConnectionAccount(held, "anthropic:via:cliproxy:c1")).toBe(false);
    expect(carriesAccountUseSwitch(held.profiles["cliproxy:default"], "arc", held, "cliproxy:default")).toBe(false);
    const copyId = "anthropic:via:cliproxy:c1";
    expect(carriesAccountUseSwitch(held.profiles[copyId], "arc", held, copyId)).toBe(true);
  });

  it("refuses to be switched, with its plain reason marked", () => {
    const held = store();
    const written = setAccountUse(held, "cliproxy:default", "arc", { ...OFF, at: AT });
    expect(written).toEqual({ ok: false, error: "no_switch", routerConnection: true });
    expect(held.arcUse).toBeUndefined();
  });

  it("a stored setting on it is ignored by the decider", () => {
    const held = store({ arcUse: { "cliproxy:default": OFF } });
    expect(accountUse(held, "cliproxy:default", "arc")).toBeUndefined();
    expect(accountUsableInArc(held, "cliproxy:default")).toBe(true);
    // Its copies serve as their own switches say.
    expect(resolveAuthProfileOrder({ store: held, provider: "anthropic" })).toEqual([
      "anthropic:via:cliproxy:c1",
      "anthropic:via:cliproxy:c2",
    ]);
  });

  it("a copy is still governed by its own switch", () => {
    const held = store({ arcUse: { "anthropic:via:cliproxy:c1": OFF } });
    expect(accountUsableInArc(held, "anthropic:via:cliproxy:c1")).toBe(false);
    expect(resolveAuthProfileOrder({ store: held, provider: "anthropic" })).toEqual(["anthropic:via:cliproxy:c2"]);
  });

  it("the wire shows no switch on it, and the copies' switches as before", () => {
    const held = store({ arcUse: { "cliproxy:default": OFF, "anthropic:via:cliproxy:c1": OFF } });
    const status = {
      providers: [
        { id: "cliproxy:default", source: "profile" },
        { id: "anthropic:via:cliproxy:c1", source: "profile" },
      ],
    } as unknown as OnboardStatus;
    const rows = withAccountUses(status, { store: () => held, agentName: (id) => id }).providers as Array<{
      id: string;
      uses?: Record<string, { allowed: boolean }>;
    }>;
    expect(rows.find((row) => row.id === "cliproxy:default")?.uses).toBeUndefined();
    expect(rows.find((row) => row.id === "anthropic:via:cliproxy:c1")?.uses?.arc).toMatchObject({ allowed: false });
  });
});
