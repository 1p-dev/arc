import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleOnboardAuthRemove, ROUTER_DERIVED_REMOVE_REFUSED } from "./auth-remove.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";

// Router full integration, S3: a router's derived account goes when the router stops listing it, or with the whole
// connection; the single-account Remove refuses it before it writes anything.

const KEY_REF = { source: "vault", provider: "player-one", id: "item-cliproxy-client" };

describe("removing one account", () => {
  let stateDir: string;
  let authPath: string;
  let previousSingleStore: string | undefined;
  let previousStateDir: string | undefined;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-remove-derived-"));
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    const agentDir = path.join(stateDir, "agents", "default", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    authPath = path.join(agentDir, "auth-profiles.json");
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
          "cliproxy:a1": {
            type: "api_key",
            provider: "cliproxy",
            keyRef: KEY_REF,
            metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a1" },
          },
          "cliproxy:hand": { type: "api_key", provider: "cliproxy", keyRef: { ...KEY_REF, id: "operator-own" } },
        },
      }),
      "utf8",
    );
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const profiles = () => Object.keys((JSON.parse(fs.readFileSync(authPath, "utf8")) as { profiles: object }).profiles);

  it("refuses a router's derived account and leaves the store as it was", async () => {
    const result = await handleOnboardAuthRemove({ profileId: "cliproxy:a1", stateDir, log: log as never });
    expect(result).toEqual({ ok: false, error: ROUTER_DERIVED_REMOVE_REFUSED });
    expect(profiles().toSorted()).toEqual(["cliproxy:a1", "cliproxy:default", "cliproxy:hand"]);
  });
});
