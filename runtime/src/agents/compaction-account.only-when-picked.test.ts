import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolvePiCredentialMapFromStore } from "./pi-auth-credentials.js";

// T-1207: compaction (its own account and pi's per-provider fallback credential) never falls back to an account that
// is only when picked while another account of the provider is placed for chat, off in Arc or not.

const HOUR = 60 * 60 * 1000;
const mockState = vi.hoisted(() => ({ store: { version: 1, profiles: {} } as AuthProfileStore }));

vi.mock("./auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.js")>()),
  ensureAuthProfileStore: () => mockState.store,
}));

const { resolveCompactionAccount } = await import("./compaction-account.js");

function franksStore(): AuthProfileStore {
  const now = Date.now();
  return {
    version: 1,
    profiles: {
      "xai:default": { type: "oauth", provider: "xai", access: "a", refresh: "r", expires: now + HOUR },
      "xai:api-key": { type: "api_key", provider: "xai", key: "xai-test" }, // secret-scan-ok: inert fixture
    },
    accountPlace: { "xai:api-key": "not_routable" },
    arcUse: { "xai:default": { allowed: false, by: "operator", at: new Date(now - HOUR).toISOString() } },
  };
}

const entry: SessionEntry = { sessionId: "session-1", updatedAt: 1 };

describe("compaction and only-when-picked accounts (T-1207)", () => {
  it("an agent's compaction takes no account: the key is not the off sign-in's fallback", () => {
    mockState.store = franksStore();
    expect(
      resolveCompactionAccount({
        cfg: {} as PlayerOneConfig,
        entry,
        provider: "xai",
        agentDir: "/tmp/t1207-compaction",
      }),
    ).toEqual({ skip: "account_unavailable" });
  });

  it("a picked account off in Arc: no other only-when-picked account compacts the chat, one on for Chat may", () => {
    const decide = (other: "routable" | "not_routable", personsOwnChat: boolean) => {
      mockState.store = {
        ...franksStore(),
        accountPlace: { "xai:default": "not_routable", "xai:api-key": other },
      };
      return resolveCompactionAccount({
        cfg: {} as PlayerOneConfig,
        entry: { ...entry, authProfileOverride: "xai:default", authProfileOverrideSource: "user" },
        provider: "xai",
        agentDir: "/tmp/t1207-compaction",
        personsOwnChat,
      });
    };
    expect(decide("not_routable", true)).toEqual({ skip: "account_unavailable" });
    expect(decide("not_routable", false)).toEqual({ skip: "account_unavailable" });
    // The compactor chooses among the accounts that are on for Chat.
    expect(decide("routable", true)).toEqual({});
  });

  it("pi's fallback credential for the provider is not the only-when-picked key", () => {
    expect(resolvePiCredentialMapFromStore(franksStore()).xai).toBeUndefined();
  });

  it("pi keeps a provider whose only account is only when picked (its only way in)", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "openrouter:default": { type: "api_key", provider: "openrouter", key: "or-test" } }, // secret-scan-ok: inert fixture
      accountPlace: { "openrouter:default": "not_routable" },
    };
    expect(resolvePiCredentialMapFromStore(store).openrouter).toBeDefined();
  });
});
