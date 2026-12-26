/**
 * The Antigravity sign-in hook, bound as core binds it, keeps each home on a computer its own account. A limit
 * on a session in `agy2-home` rests `google-antigravity:<node>~agy2-home` only and names the computer with its home;
 * usage lists one entry per home in use; and the writer keeps the home on the credential, refusing a home that is no
 * folder name.
 *
 * Real `auth-profiles.json` and `1p.db` in a state dir of the test's own.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAntigravityHarnessSignIn } from "../../../extensions/google-antigravity/antigravity-sign-in.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { resetMachineQuotaCacheForTests } from "../../gateway/harness-pool/machine-quota-store.js";
import { resetMachineFreshnessForTests } from "../../gateway/harness-pool/machine-sessions.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agent-harness/store.js";
import { clearRuntimeAuthProfileStoreSnapshots, loadAuthProfileStore } from "../auth-profiles/store.js";
import { recordMachineSignIn } from "./machine-sign-in-account.js";
import { bindProviderHarnessSignIn } from "./sign-in.js";

const NODE = "node-homes-02";
const MACHINE = "studio-box";
const HOME = "agy2-home";
const DEFAULT_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);
const HOME_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER, HOME);
const REACHED = "Individual quota reached for Gemini Models. Resets in 2h54m.";

const DEFAULT_COMPUTER = { name: MACHINE, nodeId: NODE };
const HOME_COMPUTER = { name: MACHINE, nodeId: NODE, home: HOME };

let stateDir = "";
const saved: Record<string, string | undefined> = {};

/** A fresh hook each time: the bound one is cached per hook object. */
const hook = () => bindProviderHarnessSignIn(GOOGLE_ANTIGRAVITY_PROVIDER, buildAntigravityHarnessSignIn());

const told = (home?: string) =>
  recordMachineSignIn({
    provider: GOOGLE_ANTIGRAVITY_PROVIDER,
    nodeId: NODE,
    ...(home ? { home } : {}),
    computerName: MACHINE,
    now: Date.now(),
    change: { kind: "told", status: "signed-in" },
  });

beforeEach(async () => {
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AUTH_SINGLE_STORE", "PLAYER_ONE_AGENT_DIR"]) {
    saved[key] = process.env[key];
  }
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1215-sign-in-homes-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_AGENT_DIR = path.join(stateDir, "agents", "default", "agent");
  closePlayerOneDb();
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  clearRuntimeAuthProfileStoreSnapshots();
  const now = Date.now();
  const provenance = { createdBy: "test", createdAt: now, updatedBy: "test", updatedAt: now };
  await changeMachine(MACHINE, () => ({
    write: { name: MACHINE, kind: "sidekick", nodeId: NODE, setup: [], notes: "", provenance },
    result: undefined,
  }));
});

afterEach(() => {
  resetMachineQuotaCacheForTests();
  resetMachineFreshnessForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  closePlayerOneDb();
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

describe("a limit on a session in a sign-in home", () => {
  it("rests only that home's account, and its sentence names the home", async () => {
    await told();
    await told(HOME);
    const signIn = hook();
    const now = Date.now();
    const watch = signIn.watch({
      sessionKey: "agent:agy-b:acp:1",
      agentId: "agy-b",
      computer: HOME_COMPUTER,
      now: () => now,
    });
    watch.turnFailed(new Error(`Antigravity CLI prompt failed: ${REACHED}`));

    const until = now + (2 * 60 + 54) * 60_000;
    await vi.waitFor(() => {
      clearRuntimeAuthProfileStoreSnapshots();
      expect(loadAuthProfileStore().usageStats?.[HOME_ID]?.usageCooldownUntil).toBe(until);
    });
    const store = loadAuthProfileStore();
    expect(store.usageStats?.[DEFAULT_ID]?.usageCooldownUntil).toBeUndefined();
    expect(Object.keys(store.profiles).toSorted()).toEqual([DEFAULT_ID, HOME_ID].toSorted());

    expect(
      signIn.restingRefusal({ agentId: "agy-a", computer: DEFAULT_COMPUTER, now, refused: "start" }),
    ).toBeUndefined();
    expect(signIn.restingRefusal({ agentId: "agy-b", computer: HOME_COMPUTER, now, refused: "start" })).toBe(
      `Antigravity CLI on ${MACHINE} (~/${HOME}) is at its Google limit until ${new Date(until).toISOString()}, as Accounts & Pools shows, so its session was not started. It can run again after that time.`,
    );
    const hidden = { agentId: "agy-b", computer: HOME_COMPUTER, now, refused: "turn", redactLocations: true } as const;
    expect(signIn.restingRefusal(hidden)).toBe(
      `Antigravity CLI is at its Google limit until ${new Date(until).toISOString()}, as Accounts & Pools shows, so this turn was not sent. It can run again after that time.`,
    );
    expect(watch.limitOf?.(new Error(`Antigravity CLI prompt failed: ${REACHED}`))).toEqual({ resetsAt: until });
    expect(watch.limitOf?.(new Error("connection lost"))).toBeUndefined();
    expect(watch.details?.(now)).toEqual({ restingUntil: new Date(until).toISOString(), restingReason: "limit" });
    const defaultWatch = signIn.watch({
      sessionKey: "agent:agy-a:acp:1",
      agentId: "agy-a",
      computer: DEFAULT_COMPUTER,
      now: () => now,
    });
    expect(defaultWatch.details?.(now)).toEqual({});
  });

  it("sends its account writes to that home's id", async () => {
    const write = vi.fn(async () => undefined);
    const now = Date.parse("2026-12-14T22:00:00Z");
    const watch = hook().watch({
      sessionKey: "agent:agy-b:acp:1",
      agentId: "agy-b",
      computer: HOME_COMPUTER,
      now: () => now,
      write,
    });
    watch.turnFailed(new Error(`Antigravity CLI prompt failed: ${REACHED}`));
    await vi.waitFor(() =>
      expect(write).toHaveBeenCalledWith({
        nodeId: NODE,
        home: HOME,
        computerName: MACHINE,
        now,
        change: { kind: "resting", rest: { until: now + (2 * 60 + 54) * 60_000, reason: "limit" } },
      }),
    );
  });
});

describe("usage entries with two homes on one computer", () => {
  it("gives one entry per home, each with its own account id, and the home only on the home's", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("agy-a", "antigravity"), machine: MACHINE });
    await setAgentHarness({ ...defaultAgentHarnessRow("agy-b", "antigravity"), machine: MACHINE, signInHome: HOME });
    await setAgentHarness({ ...defaultAgentHarnessRow("agy-c", "antigravity"), machine: MACHINE, signInHome: HOME });

    const entries = hook().usageEntries();
    expect(entries).toHaveLength(2);
    const byId = Object.fromEntries(entries.map((entry) => [entry.profileId, entry]));
    expect(Object.keys(byId).toSorted()).toEqual([DEFAULT_ID, HOME_ID].toSorted());

    expect(byId[DEFAULT_ID]?.signIn).toMatchObject({ nodeId: NODE, computerName: MACHINE, agentIds: ["agy-a"] });
    expect(byId[DEFAULT_ID]?.signIn).not.toHaveProperty("home");
    expect(byId[DEFAULT_ID]?.displayName).toBe(`Google · ${MACHINE}`);

    expect(byId[HOME_ID]?.signIn).toMatchObject({
      nodeId: NODE,
      home: HOME,
      computerName: MACHINE,
      agentIds: ["agy-b", "agy-c"],
    });
    expect(byId[HOME_ID]?.displayName).toBe(`Google · ${MACHINE} (~/${HOME})`);
  });
});

describe("recordMachineSignIn with a sign-in home", () => {
  it("writes the credential with its home under the home's id", async () => {
    const account = await told(HOME);
    expect(account).toMatchObject({ type: "machine", nodeId: NODE, home: HOME, status: "signed-in" });
    clearRuntimeAuthProfileStoreSnapshots();
    const store = loadAuthProfileStore();
    expect(Object.keys(store.profiles)).toEqual([`google-antigravity:${NODE}~${HOME}`]);
    expect(store.profiles[HOME_ID]).toMatchObject({
      type: "machine",
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      home: HOME,
      status: "signed-in",
    });
  });

  it("writes no home on the default home's credential", async () => {
    await told();
    clearRuntimeAuthProfileStoreSnapshots();
    const store = loadAuthProfileStore();
    expect(Object.keys(store.profiles)).toEqual([`google-antigravity:${NODE}`]);
    expect(store.profiles[DEFAULT_ID]).not.toHaveProperty("home");
  });

  it.each([".gemini", "..", "a/b", "../escape", "a~b", "x".repeat(65)])(
    "writes nothing for the home %j, which is no folder name",
    async (home) => {
      expect(await told(home)).toBeUndefined();
      expect(
        await recordMachineSignIn({
          provider: GOOGLE_ANTIGRAVITY_PROVIDER,
          nodeId: NODE,
          home,
          now: Date.now(),
          change: { kind: "resting", rest: { until: Date.now() + 60_000, reason: "limit" } },
        }),
      ).toBeUndefined();
      clearRuntimeAuthProfileStoreSnapshots();
      const store = loadAuthProfileStore();
      expect(store.profiles).toEqual({});
      expect(store.usageStats ?? {}).toEqual({});
    },
  );
});
