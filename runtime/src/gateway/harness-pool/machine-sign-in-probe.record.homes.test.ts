import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POSIX_PATHS } from "../../acp/harness-client/place/posix.js";
import type { AgentHarnessRow } from "../../agents/agent-harness/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { recordMachineSignIn } from "../../agents/harnesses/machine-sign-in-account.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import type { MachineRecord } from "../../machines/types.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { resetMachineFreshnessForTests, resolveMachineQuotaState } from "./machine-sessions.js";
import {
  clearSignInProbeCache,
  listHarnessMachineSignIns,
  refreshHarnessMachineSignIns,
} from "./machine-sign-in-probe.js";

/**
 * A sign-in home's probe (the Machines tab's Refresh, or the list's background probe) that answers signed in records the
 * home's account when it has none, through the writer's create-only `probed` change, its switch copied once from the
 * computer's own sign-in. It never changes an account that exists, never writes on a failed, offline or signed-out
 * probe, and never writes for the account's own home.
 */

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const NODE = "node-wsl";
const HOME_DIR = "agy2-home";
const HOME_STORE = `home:${HOME_DIR}`;
const OWN_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);
const HOME_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER, HOME_DIR);
const AT = "2026-12-16T11:00:00.000Z";
const EMAIL = "home-coder@example.test"; // pii-ok

const MACHINES: MachineRecord[] = [{ name: "dev-wsl", kind: "sidekick", nodeId: NODE, setup: [], notes: "" }];
const NODES: NodeListNode[] = [
  {
    nodeId: NODE,
    displayName: "Workstation WSL",
    platform: "linux",
    caps: ["sidekick:full-access"],
    commands: ["shell.run"],
    paired: true,
    connected: true,
  },
];

function harnessRow(agentId: string, signInHome: string | null): AgentHarnessRow {
  return {
    agentId,
    harness: "antigravity",
    machine: "dev-wsl",
    reach: "computer",
    readOnly: false,
    model: null,
    models: [],
    effort: null,
    mcpServers: [],
    routingProfile: null,
    modelSetBy: null,
    signInHome,
  };
}

type Answer = { code: number; answer: string } | "throws";

let store: AuthProfileStore;

/** The real writer over the in-memory store, its lock a plain apply. */
const recordProbedHome: typeof recordMachineSignIn = async (params) =>
  await recordMachineSignIn(params, {
    read: () => store,
    update: (async ({ updater }: { updater: (fresh: AuthProfileStore) => boolean }) => {
      updater(store);
      return store;
    }) as never,
    markCooldown: (async () => undefined) as never,
    clearCooldown: (async () => undefined) as never,
  });

function deps(answer: Answer, rows: AgentHarnessRow[] = [harnessRow("agy-home", HOME_DIR)], online = true) {
  return {
    now: () => NOW,
    listMachines: () => MACHINES,
    listHarnesses: () => rows,
    listNodes: () => (online ? NODES : NODES.map((node) => ({ ...node, connected: false }))),
    store: () => store,
    recordProbedHome,
    placeFor: () => ({
      facts: { os: "linux" as const, wsl: false, shell: "sh", connected: true, relay: "unix" as const },
      paths: POSIX_PATHS,
      home: async () => "/home/user",
      findCli: async () => "/home/user/.local/bin/agy",
      run: async () => {
        if (answer === "throws") {
          throw new Error("timed out");
        }
        return answer;
      },
    }),
  };
}

const SIGNED_IN: Answer = { code: 0, answer: `Signed in as ${EMAIL} (Google OAuth)\n` };

/** The computer's own sign-in, signed in, with its switch as given. */
function ownAccount(allowed: boolean) {
  store.profiles[OWN_ID] = {
    type: "machine",
    provider: GOOGLE_ANTIGRAVITY_PROVIDER,
    nodeId: NODE,
    status: "signed-in",
    statusAt: 1,
  };
  store.agentUse = { ...store.agentUse, [OWN_ID]: { allowed, by: "operator", at: AT } };
}

const poolRow = () =>
  resolveMachineQuotaState({ store, nodeId: NODE, home: HOME_DIR, provider: GOOGLE_ANTIGRAVITY_PROVIDER, now: NOW });

beforeEach(() => {
  store = { version: 1, profiles: {} };
  clearSignInProbeCache();
  resetMachineFreshnessForTests();
});

afterEach(() => {
  clearSignInProbeCache();
  resetMachineFreshnessForTests();
});

describe("a sign-in home's probe records its missing account", () => {
  it("a good probe on a missing home creates the account, signed in with the email, its switch copied", async () => {
    ownAccount(true);
    // Before: the pool view's machine row read the home signed out, for want of an account.
    expect(poolRow().signedIn).toBe(false);
    const refreshed = await refreshHarnessMachineSignIns({ harness: "antigravity" }, deps(SIGNED_IN));
    expect(refreshed.signIns.find((entry) => entry.storeId === HOME_STORE)).toMatchObject({
      signedIn: true,
      email: EMAIL,
    });
    expect(store.profiles[HOME_ID]).toMatchObject({
      type: "machine",
      nodeId: NODE,
      home: HOME_DIR,
      status: "signed-in",
      email: EMAIL,
      metadata: { computerName: "dev-wsl" },
    });
    expect(store.agentUse?.[HOME_ID]).toEqual({ allowed: true, by: "operator", at: AT });
    expect(poolRow()).toMatchObject({ signedIn: true });
  });

  it("straight after setup recorded the account, the home's rows read signed in with the email, before any probe", async () => {
    ownAccount(true);
    // What setup's probe of the home writes (`setup-own-sign-in.homes.test.ts`).
    await recordProbedHome({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      home: HOME_DIR,
      computerName: "dev-wsl",
      now: NOW,
      change: { kind: "probed", email: EMAIL },
    });
    expect(poolRow()).toMatchObject({ signedIn: true });
    // Offline, so no probe runs: the entry reads the stored account.
    const listed = await listHarnessMachineSignIns({ harness: "antigravity" }, deps(SIGNED_IN, undefined, false));
    expect(listed.signIns.find((entry) => entry.storeId === HOME_STORE)).toMatchObject({
      signedIn: true,
      email: EMAIL,
    });
  });

  it("the list's background probe records it too", async () => {
    ownAccount(false);
    await listHarnessMachineSignIns({ harness: "antigravity" }, deps(SIGNED_IN));
    // The background probe is not awaited by the list: a refresh call is, and joins it in flight or reads its cache.
    await refreshHarnessMachineSignIns({ harness: "antigravity" }, deps(SIGNED_IN));
    expect(store.profiles[HOME_ID]).toMatchObject({ status: "signed-in" });
    expect(store.agentUse?.[HOME_ID]).toMatchObject({ allowed: false });
  });

  it("a good probe on an existing home whose switch is off leaves the switch and status, and anchors the email it saw", async () => {
    ownAccount(true);
    store.profiles[HOME_ID] = {
      type: "machine",
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      home: HOME_DIR,
      status: "expired",
      statusAt: 5,
      email: "older@example.test", // pii-ok
    };
    store.agentUse = { ...store.agentUse, [HOME_ID]: { allowed: false, by: "operator", at: AT } };
    const before = structuredClone(store);
    await refreshHarnessMachineSignIns({ harness: "antigravity" }, deps(SIGNED_IN));
    // The switch, the status and the time stay. An account stored before the identity check takes the email the
    // computer showed as its anchor, marked "check this account" since it differs, and is not refused for it.
    expect(store.agentUse).toEqual(before.agentUse);
    expect(store.profiles[HOME_ID]).toEqual({
      ...before.profiles[HOME_ID],
      email: EMAIL,
      metadata: { seenEmail: EMAIL, identityAnchored: "1", identityCheck: "1" },
    });
  });

  it.each([
    ["signed out", { code: 1, answer: "Not signed in\n" } as Answer, true],
    ["failed", "throws" as Answer, true],
    ["unanswered (exit 2)", { code: 2, answer: "" } as Answer, true],
    ["offline", SIGNED_IN, false],
  ])("a %s probe writes nothing", async (_name, answer, online) => {
    ownAccount(true);
    const before = structuredClone(store);
    await refreshHarnessMachineSignIns({ harness: "antigravity" }, deps(answer, undefined, online));
    expect(store).toEqual(before);
  });

  it("never downgrades or removes an existing home account on a signed-out or failed probe", async () => {
    ownAccount(true);
    store.profiles[HOME_ID] = {
      type: "machine",
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      home: HOME_DIR,
      status: "signed-in",
      statusAt: 5,
    };
    const before = structuredClone(store);
    await refreshHarnessMachineSignIns({ harness: "antigravity" }, deps({ code: 1, answer: "Not signed in\n" }));
    clearSignInProbeCache();
    await refreshHarnessMachineSignIns({ harness: "antigravity" }, deps("throws"));
    expect(store).toEqual(before);
  });

  it("the account's own home is unchanged: its probe records nothing", async () => {
    const before = structuredClone(store);
    const refreshed = await refreshHarnessMachineSignIns(
      { harness: "antigravity" },
      { ...deps(SIGNED_IN, [harnessRow("agy-own", null)]) },
    );
    expect(refreshed.signIns.find((entry) => entry.storeId === "default")).toMatchObject({ signedIn: true });
    expect(store).toEqual(before);
  });
});
