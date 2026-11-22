import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "./store.js";

/**
 * The runtime's auth snapshot is frozen at activation, but an account's facts that its provider's reads refresh while
 * it runs (GitHub Copilot's `paidExtra` and `copilotModels`) are overlaid from disk, so a plan changed since is seen
 * without a restart. Only those facts, and only while the account on disk holds the snapshot's own credential: a
 * different token reconnected under the same label mid-run must not lend the run, which still holds the old token,
 * its facts (review of lane O: a held paid-extra account could otherwise read as in the plan).
 */

const PROFILE = "github-copilot:default";
let agentDir: string;
let authPath: string;
let previousSingleStore: string | undefined;

function writeDisk(keyRefId: string, metadata: Record<string, string>): void {
  fs.writeFileSync(
    authPath,
    JSON.stringify({
      version: 1,
      profiles: {
        [PROFILE]: {
          type: "api_key",
          provider: "github-copilot",
          keyRef: { source: "vault", provider: "player-one", id: keyRefId },
          metadata,
        },
      },
    }),
    "utf8",
  );
}

beforeEach(() => {
  previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "account-facts-overlay-"));
  authPath = path.join(agentDir, "auth-profiles.json");
  writeDisk("item-a", { paidExtra: "on", copilotModels: "gpt-4.1,claude-sonnet-5.5", name: "Work" });
  replaceRuntimeAuthProfileStoreSnapshots([{ agentDir, store: ensureAuthProfileStore(agentDir) }]);
});

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  if (previousSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
  }
  fs.rmSync(agentDir, { recursive: true, force: true });
});

const metadataNow = () => ensureAuthProfileStore(agentDir).profiles[PROFILE]?.metadata;

describe("an account's facts through the frozen runtime snapshot", () => {
  it("follow the provider's latest read of the same credential", () => {
    writeDisk("item-a", { paidExtra: "off", copilotModels: "gpt-4.1", name: "Work" });
    expect(metadataNow()).toMatchObject({ paidExtra: "off", copilotModels: "gpt-4.1" });
  });

  it("are not lent by a different token reconnected under the same label", () => {
    writeDisk("item-b", { paidExtra: "off", copilotModels: "gpt-4.1", name: "Work" });
    expect(metadataNow()).toMatchObject({ paidExtra: "on", copilotModels: "gpt-4.1,claude-sonnet-5.5" });
  });

  it("are the only metadata taken from disk", () => {
    writeDisk("item-a", { paidExtra: "off", copilotModels: "gpt-4.1", name: "Renamed on disk", extra: "x" });
    const metadata = metadataNow();
    expect(metadata).toMatchObject({ paidExtra: "off", copilotModels: "gpt-4.1", name: "Work" });
    expect(metadata).not.toHaveProperty("extra");
  });
});
