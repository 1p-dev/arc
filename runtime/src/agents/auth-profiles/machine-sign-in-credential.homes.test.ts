import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { machineSignInIdMatches, parseMachineSignInCredential } from "./machine-sign-in-credential.js";
import { loadAuthProfileStoreForAgent, saveAuthProfileStore } from "./store.js";
import type { MachineSignInCredential } from "./types.js";

/**
 * A sign-in held in a home of its own on a computer (T-1215): the stored account keeps its `home`, and its id must carry
 * that home after `~`, so the store keeps it beside the computer's default account and drops a mismatched one.
 */

const NODE = "node-7f3a";
const HOME = "agy2-home";
const DEFAULT_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);
const HOME_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER, HOME);
const DEFAULT_ACCOUNT: MachineSignInCredential = {
  type: "machine",
  provider: GOOGLE_ANTIGRAVITY_PROVIDER,
  nodeId: NODE,
  status: "signed-in",
  statusAt: 1_764_190_000_000,
};
const HOME_ACCOUNT: MachineSignInCredential = {
  ...DEFAULT_ACCOUNT,
  home: HOME,
  email: "second@example.com",
};

let agentDir: string;
let authPath: string;
let previousSingleStore: string | undefined;

function writeDisk(profiles: Record<string, unknown>): void {
  fs.writeFileSync(authPath, JSON.stringify({ version: 1, profiles }), "utf8");
}

function load() {
  return loadAuthProfileStoreForAgent(agentDir, { mode: "canonical-no-external-sync" });
}

beforeEach(() => {
  previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "machine-sign-in-homes-"));
  authPath = path.join(agentDir, "auth-profiles.json");
});

afterEach(() => {
  if (previousSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
  }
  fs.rmSync(agentDir, { recursive: true, force: true });
});

describe("a sign-in held in a home of its own", () => {
  it("keeps a valid home when parsed", () => {
    expect(parseMachineSignInCredential({ ...HOME_ACCOUNT })).toEqual(HOME_ACCOUNT);
  });

  it("leaves no home on an account parsed without one", () => {
    const parsed = parseMachineSignInCredential({ ...DEFAULT_ACCOUNT });
    expect(parsed).toEqual(DEFAULT_ACCOUNT);
    expect(parsed && "home" in parsed).toBe(false);
  });

  it("refuses an entry whose home is not a valid name", () => {
    for (const home of ["..", ".gemini", "a/b", "a~b", "", 7, null]) {
      expect(parseMachineSignInCredential({ ...DEFAULT_ACCOUNT, home })).toBeUndefined();
    }
  });

  it("matches an id with the home only to an account with that home, and the plain id only to one without", () => {
    expect(machineSignInIdMatches(`${GOOGLE_ANTIGRAVITY_PROVIDER}:${NODE}~${HOME}`, HOME_ACCOUNT)).toBe(true);
    expect(machineSignInIdMatches(DEFAULT_ID, HOME_ACCOUNT)).toBe(false);
    expect(machineSignInIdMatches(DEFAULT_ID, DEFAULT_ACCOUNT)).toBe(true);
    expect(machineSignInIdMatches(HOME_ID, DEFAULT_ACCOUNT)).toBe(false);
    expect(machineSignInIdMatches(`${GOOGLE_ANTIGRAVITY_PROVIDER}:${NODE}~other-home`, HOME_ACCOUNT)).toBe(false);
  });

  it("survives a store save and reload beside the computer's default account, which is unchanged", () => {
    writeDisk({ [DEFAULT_ID]: DEFAULT_ACCOUNT, [HOME_ID]: HOME_ACCOUNT });
    const store = load();
    expect(store.profiles[DEFAULT_ID]).toEqual(DEFAULT_ACCOUNT);
    expect(store.profiles[HOME_ID]).toEqual(HOME_ACCOUNT);
    saveAuthProfileStore(store, agentDir);
    const reloaded = load();
    expect(reloaded.profiles[DEFAULT_ID]).toEqual(DEFAULT_ACCOUNT);
    expect(reloaded.profiles[HOME_ID]).toEqual(HOME_ACCOUNT);
  });

  it("drops a home account stored at the plain id, and a default account stored at a home id", () => {
    writeDisk({ [DEFAULT_ID]: HOME_ACCOUNT, [HOME_ID]: DEFAULT_ACCOUNT });
    expect(load().profiles).toEqual({});
  });

  it("drops an entry with an invalid home even at the id it names", () => {
    writeDisk({ [`${GOOGLE_ANTIGRAVITY_PROVIDER}:${NODE}~..`]: { ...DEFAULT_ACCOUNT, home: ".." } });
    expect(load().profiles).toEqual({});
  });
});
