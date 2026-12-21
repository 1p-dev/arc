/**
 * Forgetting a sign-in home against a real store on disk, with nothing injected for the delete: the home's account
 * goes, and every per-account map keyed by it goes with it (the four use switches, the parking and the usage stats),
 * through the reconcile `updateAuthProfileStoreWithLock` runs on each write. A home added again under the same id
 * starts on its defaults.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots, loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { forgetSignInHome } from "./sign-in-home-forget.js";

const NODE = "node-forget-01";
const MACHINE = "forget-box";
const HOME = "agy3-home";
const HOME_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER, HOME);
const OWN_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);
const NOW = Date.parse("2026-12-21T21:00:00Z");
const SWITCH = { allowed: true, by: "operator", at: "2026-12-21T20:00:00.000Z" };

let stateDir = "";
let agentDir = "";
const saved: Record<string, string | undefined> = {};

const account = (home?: string) => ({
  type: "machine",
  provider: GOOGLE_ANTIGRAVITY_PROVIDER,
  nodeId: NODE,
  ...(home ? { home } : {}),
  status: "signed-in",
  statusAt: NOW,
});

/** Every map keyed by one account, for both the home's and the computer's own sign-in. */
function perAccount<T>(value: T): Record<string, T> {
  return { [HOME_ID]: value, [OWN_ID]: value };
}

beforeEach(async () => {
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AUTH_SINGLE_STORE", "PLAYER_ONE_AGENT_DIR"]) {
    saved[key] = process.env[key];
  }
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sign-in-home-forget-"));
  agentDir = path.join(stateDir, "agents", "default", "agent");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  closeRoutingStore();
  closePlayerOneDb();
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  const provenance = { createdBy: "test", createdAt: NOW, updatedBy: "test", updatedAt: NOW };
  await changeMachine(MACHINE, () => ({
    write: { name: MACHINE, kind: "sidekick", nodeId: NODE, setup: [], notes: "", provenance },
    result: undefined,
  }));
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: { [HOME_ID]: account(HOME), [OWN_ID]: account() },
      agentUse: perAccount(SWITCH),
      arcUse: perAccount(SWITCH),
      unattendedUse: perAccount(SWITCH),
      othersUse: perAccount(SWITCH),
      operatorDisabled: perAccount({ setAt: NOW }),
      usageStats: perAccount({ usageCooldownUntil: NOW + 60_000 }),
    }),
    "utf8",
  );
  clearRuntimeAuthProfileStoreSnapshots();
});

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  closeRoutingStore();
  closePlayerOneDb();
  setRoutingDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("forgetting a sign-in home on a real store", () => {
  it("takes every map keyed by the home's account with it, and leaves the computer's own sign-in as it was", async () => {
    const result = await forgetSignInHome(
      { harness: "antigravity", machine: MACHINE, home: HOME },
      { listHarnesses: () => [], listPools: () => [], liveSessionsOn: () => [] },
    );
    expect(result).toEqual({ ok: true, profileId: HOME_ID });

    clearRuntimeAuthProfileStoreSnapshots();
    const onDisk = JSON.parse(fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8")) as Record<
      string,
      Record<string, unknown> | undefined
    >;
    expect(onDisk.profiles?.[HOME_ID]).toBeUndefined();
    for (const key of ["agentUse", "arcUse", "unattendedUse", "othersUse", "operatorDisabled", "usageStats"]) {
      expect(onDisk[key]?.[HOME_ID], key).toBeUndefined();
      // The computer's own sign-in keeps its own.
      expect(onDisk[key]?.[OWN_ID], key).toBeDefined();
    }
    expect(loadAuthProfileStore().profiles[OWN_ID]).toBeDefined();
  });
});
