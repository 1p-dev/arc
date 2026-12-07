import { describe, expect, it } from "vitest";
import { syncExternalCliCredentials } from "./external-cli-sync.js";
import type { AuthProfileStore, OAuthCredential } from "./types.js";

const CLI_LOGIN: OAuthCredential = {
  type: "oauth",
  provider: "openai-codex",
  access: "cli-access",
  refresh: "cli-refresh",
  expires: Date.now() + 60 * 60_000,
};

describe("external CLI sync and router accounts (T-1206)", () => {
  it("never writes the host CLI's login over a router account at the sync's profile id", () => {
    const store = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "api_key",
          provider: "openai-codex",
          keyRef: { source: "vault", provider: "player-one", id: "item-router-client" },
          accountKind: "subscription",
          servedModels: ["gpt-6.2-sol"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "r6",
            label: "CLIProxyAPI",
          },
        },
      },
    } as unknown as AuthProfileStore;
    const before = JSON.stringify(store);
    const mutated = syncExternalCliCredentials(store, {
      log: false,
      readers: { codex: () => CLI_LOGIN, minimax: () => null },
    });
    expect(mutated).toBe(false);
    expect(JSON.stringify(store)).toBe(before);
  });

  it("control: still syncs the CLI login into an empty slot", () => {
    const store: AuthProfileStore = { version: 1, profiles: {} };
    expect(
      syncExternalCliCredentials(store, { log: false, readers: { codex: () => CLI_LOGIN, minimax: () => null } }),
    ).toBe(true);
    expect(store.profiles["openai-codex:default"]).toMatchObject({ type: "oauth", access: "cli-access" });
  });
});
