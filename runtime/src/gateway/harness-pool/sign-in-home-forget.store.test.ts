/**
 * Forgetting a sign-in home against real stores on disk, with the auth store in its production mode (one canonical
 * store, `PLAYER_ONE_AUTH_SINGLE_STORE` unset), and nothing injected for the delete:
 *
 * - the home's account goes, and every per-account map keyed by it goes with it (the four use switches, the parking and
 *   the usage stats), through the reconcile every store write runs;
 * - another harness agent whose model names the home refuses the forget, and nothing changes (the independent review's
 *   probe);
 * - a reference that appears after the check (a race) is never rewritten: the forget's delete runs with
 *   `afterwards: "report"`, so the routing list and the agent's models keep their entries, dangling, and a warning names
 *   them. An ordinary removal on the same set-up keeps the routing list and the agent's chosen model too, but takes the
 *   account's entry out of the agent's allowed models, which is what this guards against.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "../../agents/agent-harness/store.js";
import { log as authLog } from "../../agents/auth-profiles/constants.js";
import { recheckAuthSingleStoreEnabled, resolveAuthStorePath } from "../../agents/auth-profiles/paths.js";
import { deleteAuthProfile } from "../../agents/auth-profiles/profiles.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store.js";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import { readRemovedAccounts } from "../../agents/routing/removed-accounts.js";
import {
  closeRoutingStore,
  readRoutingTable,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../../agents/routing/store.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { forgetSignInHome } from "./sign-in-home-forget.js";

const NODE = "node-forget-01";
const MACHINE = "forget-box";
const HOME = "agy3-home";
const HOME_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER, HOME);
const OWN_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);
const HOME_ENTRY = `google-antigravity/gemini-3-pro@${HOME_ID}`;
const OTHER_ENTRY = "google-antigravity/gemini-3-flash";
const NOW = Date.parse("2026-12-21T21:00:00Z");
const SWITCH = { allowed: true, by: "operator", at: "2026-12-21T20:00:00.000Z" };
const ENV_KEYS = ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AUTH_SINGLE_STORE", "PLAYER_ONE_AGENT_DIR"];

let root = "";
const saved: Record<string, string | undefined> = {};

const account = (home?: string) =>
  ({
    type: "machine",
    provider: GOOGLE_ANTIGRAVITY_PROVIDER,
    nodeId: NODE,
    ...(home ? { home } : {}),
    status: "signed-in",
    statusAt: NOW,
  }) as AuthProfileCredential;

/** Every map keyed by one account, for both the home's and the computer's own sign-in. */
function perAccount<T>(value: T): Record<string, T> {
  return { [HOME_ID]: value, [OWN_ID]: value };
}

/** Another agent, in another home, whose chosen model and one of two allowed models name the home's account. */
async function otherAgentNamingTheHome(): Promise<void> {
  await setAgentHarness({
    ...defaultAgentHarnessRow("agy-other", "antigravity"),
    machine: MACHINE,
    signInHome: "other-home",
    models: [HOME_ENTRY, OTHER_ENTRY],
    model: HOME_ENTRY,
  });
}

function readStoreFile(): Record<string, Record<string, unknown> | undefined> {
  clearRuntimeAuthProfileStoreSnapshots();
  return JSON.parse(fs.readFileSync(resolveAuthStorePath(), "utf8")) as Record<
    string,
    Record<string, unknown> | undefined
  >;
}

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sign-in-home-forget-"));
  // The production default: one canonical store under the home, no per-agent copy in the state dir.
  process.env.PLAYER_ONE_HOME = root;
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  delete process.env.PLAYER_ONE_AGENT_DIR;
  expect(recheckAuthSingleStoreEnabled()).toBe(true);
  closeRoutingStore();
  closePlayerOneDb();
  setRoutingDbPathForTests(path.join(root, "routing.db"));
  setPlayerOneDbPathForTests(path.join(root, "1p.db"));
  const provenance = { createdBy: "test", createdAt: NOW, updatedBy: "test", updatedAt: NOW };
  await changeMachine(MACHINE, () => ({
    write: { name: MACHINE, kind: "sidekick", nodeId: NODE, setup: [], notes: "", provenance },
    result: undefined,
  }));
  clearRuntimeAuthProfileStoreSnapshots();
  await updateAuthProfileStoreWithLock({
    updater: (store) => {
      store.profiles[HOME_ID] = account(HOME);
      store.profiles[OWN_ID] = account();
      store.agentUse = perAccount(SWITCH) as typeof store.agentUse;
      store.arcUse = perAccount(SWITCH) as typeof store.arcUse;
      store.unattendedUse = perAccount(SWITCH) as typeof store.unattendedUse;
      store.othersUse = perAccount(SWITCH) as typeof store.othersUse;
      store.operatorDisabled = perAccount({ setAt: NOW });
      store.usageStats = perAccount({ usageCooldownUntil: NOW + 60_000 });
      return true;
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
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
  recheckAuthSingleStoreEnabled();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("forgetting a sign-in home on real stores, single-store mode", () => {
  it("takes every map keyed by the home's account with it, and leaves the computer's own sign-in as it was", async () => {
    const result = await forgetSignInHome(
      { harness: "antigravity", machine: MACHINE, home: HOME },
      { liveSessionsOn: () => [] },
    );
    expect(result).toEqual({ ok: true, profileId: HOME_ID });

    const onDisk = readStoreFile();
    expect(onDisk.profiles?.[HOME_ID]).toBeUndefined();
    expect(onDisk.profiles?.[OWN_ID]).toBeDefined();
    for (const key of ["agentUse", "arcUse", "unattendedUse", "othersUse", "operatorDisabled", "usageStats"]) {
      expect(onDisk[key]?.[HOME_ID], key).toBeUndefined();
      // The computer's own sign-in keeps its own.
      expect(onDisk[key]?.[OWN_ID], key).toBeDefined();
    }
  });

  it("refuses while another agent's models name the home, naming it, and changes nothing (the review's probe)", async () => {
    await otherAgentNamingTheHome();
    const result = await forgetSignInHome(
      { harness: "antigravity", machine: MACHINE, home: HOME },
      { liveSessionsOn: () => [] },
    );
    expect(result).toMatchObject({ ok: false, code: "home_in_use", usedBy: { agentModels: ["agy-other"] } });
    expect(result.ok ? "" : result.message).toContain(
      "agents agy-other name it in their models: change their model first",
    );
    expect(readStoreFile().profiles?.[HOME_ID]).toBeDefined();
    expect(getAgentHarness("agy-other")).toMatchObject({ models: [HOME_ENTRY, OTHER_ENTRY], model: HOME_ENTRY });
  });

  it("refuses while a routing list no rule uses names the home", async () => {
    writeRoutingTable({ lists: { "agy-profile": { models: [HOME_ENTRY] } } });
    const result = await forgetSignInHome(
      { harness: "antigravity", machine: MACHINE, home: HOME },
      { liveSessionsOn: () => [] },
    );
    expect(result).toMatchObject({ ok: false, code: "home_in_use", usedBy: { routing: ["list agy-profile"] } });
    expect(readStoreFile().profiles?.[HOME_ID]).toBeDefined();
  });

  describe("a reference that appears after the check (a race)", () => {
    async function referencesAppear(): Promise<void> {
      await otherAgentNamingTheHome();
      writeRoutingTable({ lists: { "agy-profile": { models: [OTHER_ENTRY, HOME_ENTRY] } } });
    }
    /** The check reads nothing, as if the references were written between it and the delete. */
    const checkSeesNothing = {
      listHarnesses: () => [],
      references: { readTable: () => ({}) },
      liveSessionsOn: () => [],
    };

    it("forgets the home and rewrites nothing: the references stay, dangling, and a warning names them", async () => {
      await referencesAppear();
      const warn = vi.spyOn(authLog, "warn");
      const result = await forgetSignInHome({ harness: "antigravity", machine: MACHINE, home: HOME }, checkSeesNothing);
      expect(result).toEqual({ ok: true, profileId: HOME_ID });
      expect(readStoreFile().profiles?.[HOME_ID]).toBeUndefined();
      expect(getAgentHarness("agy-other")).toMatchObject({ models: [HOME_ENTRY, OTHER_ENTRY], model: HOME_ENTRY });
      expect(readRoutingTable().lists?.["agy-profile"]?.models).toContain(HOME_ENTRY);
      const left = warn.mock.calls
        .map((call) => String(call[0]))
        .find((line) => line.includes("removed-account-references-left"));
      expect(left).toContain(`profile=${HOME_ID}`);
      expect(left).toContain("lists=agy-profile");
      expect(left).toContain("agents=agy-other");
    });

    it("loses the agent's allowed entry in an ordinary removal, which keeps its chosen model and the list", async () => {
      await referencesAppear();
      expect(await deleteAuthProfile({ profileId: HOME_ID })).toMatchObject({ status: "deleted" });
      expect(getAgentHarness("agy-other")).toMatchObject({ models: [OTHER_ENTRY], model: HOME_ENTRY });
      expect(readRoutingTable().lists?.["agy-profile"]?.models).toEqual([OTHER_ENTRY, HOME_ENTRY]);
    });
  });

  describe('the removal record (read at run time as "this account was removed")', () => {
    it("is written by a report-mode removal, which rewrites nothing in the routing", async () => {
      writeRoutingTable({ lists: { "agy-profile": { models: [HOME_ENTRY] } } });
      expect(await deleteAuthProfile({ profileId: HOME_ID, afterwards: "report" })).toMatchObject({
        status: "deleted",
      });
      expect(readRemovedAccounts().get(HOME_ID)).toMatchObject({ profileId: HOME_ID, cause: "operator" });
      expect(readRoutingTable().lists?.["agy-profile"]?.models).toEqual([HOME_ENTRY]);
    });

    it("is written when a home is forgotten, as the operator's removal", async () => {
      expect(
        await forgetSignInHome({ harness: "antigravity", machine: MACHINE, home: HOME }, { liveSessionsOn: () => [] }),
      ).toEqual({ ok: true, profileId: HOME_ID });
      expect(readRemovedAccounts().get(HOME_ID)).toMatchObject({ cause: "operator" });
      expect(readRemovedAccounts().has(OWN_ID)).toBe(false);
    });
  });
});
