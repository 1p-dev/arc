import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "./types.js";

const mocks = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as AuthProfileStore,
  deleteAuthProfile: vi.fn(async () => ({ status: "removed" })),
  dependents: { total: 0, unread: [] as string[] },
}));

vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  loadAuthProfileStore: () => mocks.store,
}));
vi.mock("./profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./profiles.js")>()),
  deleteAuthProfile: mocks.deleteAuthProfile,
}));

vi.mock("../providers/retarget/retarget.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/retarget/retarget.js")>()),
  checkAccountDependents: vi.fn(async () => mocks.dependents),
}));
vi.mock("../providers/retarget/stores.js", () => ({ liveRetargetStores: () => ({}) }));

const { retireSupersededDeadOriginProfile } = await import("./oauth-connect-common.js");

const DEAD = { oauthRefreshFailure: { kind: "terminal" } };

function log() {
  const lines: string[] = [];
  return {
    lines,
    logger: {
      info: (m: string) => lines.push(m),
      warn: (m: string) => lines.push(m),
      error: (m: string) => lines.push(m),
    },
  };
}

describe("retireSupersededDeadOriginProfile and router accounts (T-1206)", () => {
  beforeEach(() => {
    mocks.deleteAuthProfile.mockClear();
    mocks.dependents = { total: 0, unread: [] };
  });

  it("never retires a router account a sign-in started from, even when its stats read dead", async () => {
    mocks.store = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a5": {
          type: "api_key",
          provider: "anthropic",
          keyRef: { source: "vault", provider: "player-one", id: "item-router-client" },
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a5",
            ref: "r",
            label: "CLIProxyAPI",
          },
        },
      },
      usageStats: { "anthropic:via:cliproxy:a5": DEAD },
    } as unknown as AuthProfileStore;
    const { lines, logger } = log();
    await retireSupersededDeadOriginProfile({
      originProfileId: "anthropic:via:cliproxy:a5",
      chosenProfileId: "anthropic:default",
      log: logger,
    });
    expect(mocks.deleteAuthProfile).not.toHaveBeenCalled();
    expect(lines.join("\n")).toContain("is a router account; keeping it");
  });

  it("still retires a dead direct origin (control: the delete path is reachable)", async () => {
    mocks.store = {
      version: 1,
      profiles: { "anthropic:old": { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: 1 } },
      usageStats: { "anthropic:old": DEAD },
    } as unknown as AuthProfileStore;
    await retireSupersededDeadOriginProfile({
      originProfileId: "anthropic:old",
      chosenProfileId: "anthropic:default",
      log: log().logger,
    });
    expect(mocks.deleteAuthProfile).toHaveBeenCalledTimes(1);
  });

  it("keeps a dead direct origin that something still uses, and says why", async () => {
    mocks.store = {
      version: 1,
      profiles: { "anthropic:old": { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: 1 } },
      usageStats: { "anthropic:old": DEAD },
    } as unknown as AuthProfileStore;
    for (const dependents of [
      { total: 2, unread: [] },
      { total: 0, unread: ["the routing store cannot be opened"] },
    ]) {
      mocks.dependents = dependents;
      const { lines, logger } = log();
      await retireSupersededDeadOriginProfile({
        originProfileId: "anthropic:old",
        chosenProfileId: "anthropic:default",
        log: logger,
      });
      expect(lines.join("\n")).toContain("kept superseded dead profile anthropic:old");
    }
    expect(mocks.deleteAuthProfile).not.toHaveBeenCalled();
  });
});
