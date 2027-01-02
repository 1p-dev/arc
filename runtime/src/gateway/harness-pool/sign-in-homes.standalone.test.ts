import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POSIX_PATHS } from "../../acp/harness-client/place/posix.js";
import type { AcpChannel, AcpLaunch } from "../../acp/harness-client/transport.js";
import type { AgentHarnessRow } from "../../agents/agent-harness/store.js";
import { reconcileAuthProfileStoreReferences } from "../../agents/auth-profiles/integrity.js";
import type { AuthProfileStore, MachineSignInCredential } from "../../agents/auth-profiles/types.js";
import type { MachineRecord } from "../../machines/types.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { resetMachineFreshnessForTests } from "./machine-sessions.js";
import { clearSignInProbeCache, refreshHarnessMachineSignIns } from "./machine-sign-in-probe.js";
import { clearActiveReauthsForTests, startHarnessMachineSignInReauth } from "./machine-sign-in-reauth.js";
import { forgetSignInHome, type ForgetSignInHomeDeps } from "./sign-in-home-forget.js";

// A sign-in home is kept on its own: known by the account the store keeps for it as well as by the agents that use it,
// so it is probed, read, signed in again and forgotten with no agent on it.

const NOW = Date.UTC(2026, 11, 21, 18, 0, 0);
const ACCOUNT_HOME = "/home/user";
const HOME = "agy3-home";
const HOME_STORE = `home:${HOME}`;
const HOME_ID = `google-antigravity:node-wsl~${HOME}`;

const MACHINES: MachineRecord[] = [
  { name: "dev-wsl", kind: "sidekick", nodeId: "node-wsl", setup: [], notes: "" },
  { name: "dev-win", kind: "sidekick", nodeId: "node-win", setup: [], notes: "" },
];

const NODES: NodeListNode[] = [
  {
    nodeId: "node-wsl",
    displayName: "Workstation WSL",
    platform: "linux",
    caps: ["sidekick:full-access"],
    commands: ["shell.run"],
    paired: true,
    connected: true,
  },
  {
    nodeId: "node-win",
    displayName: "Workstation",
    platform: "win32",
    caps: ["sidekick:full-access"],
    commands: ["shell.run"],
    paired: true,
    connected: true,
  },
];

function account(nodeId: string, home?: string): MachineSignInCredential {
  return {
    type: "machine",
    provider: "google-antigravity",
    nodeId,
    ...(home ? { home } : {}),
    status: "signed-in",
    statusAt: NOW,
  };
}

function storeWith(profiles: Record<string, MachineSignInCredential>): AuthProfileStore {
  return { version: 1, profiles };
}

function harnessRow(agentId: string, machine: string, signInHome: string | null): AgentHarnessRow {
  return {
    agentId,
    harness: "antigravity",
    machine,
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

type ProbeCall = { nodeId: string; env?: Readonly<Record<string, string>> };

function posixPlaceFor(calls: ProbeCall[]) {
  return (computer: { name: string; nodeId: string }) => ({
    facts: { os: "linux" as const, wsl: false, shell: "sh", connected: true, relay: "unix" as const },
    paths: POSIX_PATHS,
    home: async () => ACCOUNT_HOME,
    findCli: async () => "/home/user/.local/bin/agy",
    run: async (_command: unknown, opts: { env?: Readonly<Record<string, string>> }) => {
      calls.push({ nodeId: computer.nodeId, env: opts.env });
      const who = opts.env?.HOME ? "home-coder" : "own-coder";
      return { code: 0, answer: `Signed in as ${who}@example.test\n` }; // pii-ok
    },
  });
}

function makeChannel(): AcpChannel {
  return {
    stdin: new WritableStream(),
    stdout: new ReadableStream({
      start(controller) {
        controller.close();
      },
    }),
    exited: new Promise<number | null>(() => {}),
    stop: async () => {},
  };
}

beforeEach(() => {
  clearSignInProbeCache();
  resetMachineFreshnessForTests();
});

afterEach(async () => {
  await clearActiveReauthsForTests();
  clearSignInProbeCache();
  resetMachineFreshnessForTests();
});

describe("a stored sign-in home with no agent", () => {
  it("is probed with its own env and listed with no agents", async () => {
    const calls: ProbeCall[] = [];
    const refreshed = await refreshHarnessMachineSignIns(
      { harness: "antigravity" },
      {
        now: () => NOW,
        listMachines: () => MACHINES,
        listHarnesses: () => [],
        listNodes: () => NODES,
        store: () => storeWith({ [HOME_ID]: account("node-wsl", HOME) }),
        placeFor: posixPlaceFor(calls),
        recordProbedHome: vi.fn(async () => undefined),
      },
    );
    const inHome = refreshed.signIns.find((entry) => entry.storeId === HOME_STORE);
    expect(inHome).toMatchObject({ home: HOME, agentIds: [], signedIn: true, email: "home-coder@example.test" }); // pii-ok
    expect(calls.some((call) => call.env?.HOME === `${ACCOUNT_HOME}/${HOME}`)).toBe(true);
  });

  it("is never probed on a Windows computer", async () => {
    const calls: ProbeCall[] = [];
    const refreshed = await refreshHarnessMachineSignIns(
      { harness: "antigravity" },
      {
        now: () => NOW,
        listMachines: () => MACHINES,
        listHarnesses: () => [],
        listNodes: () => NODES,
        store: () => storeWith({ [`google-antigravity:node-win~${HOME}`]: account("node-win", HOME) }),
        placeFor: posixPlaceFor(calls),
        recordProbedHome: vi.fn(async () => undefined),
      },
    );
    expect(refreshed.signIns.some((entry) => entry.home === HOME)).toBe(false);
    expect(calls.some((call) => call.env?.HOME)).toBe(false);
  });
});

describe("the probe keeps the email it saw", () => {
  it("records the seen email for the account's own coder store, not only for a home", async () => {
    const recordProbedHome = vi.fn(async () => undefined);
    await refreshHarnessMachineSignIns(
      { harness: "antigravity" },
      {
        now: () => NOW,
        listMachines: () => MACHINES,
        listHarnesses: () => [harnessRow("agy-own", "dev-wsl", null)],
        listNodes: () => NODES,
        store: () => storeWith({ "google-antigravity:node-wsl": account("node-wsl") }),
        placeFor: posixPlaceFor([]),
        recordProbedHome,
      },
    );
    expect(recordProbedHome).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "node-wsl",
        change: { kind: "probed", begunAt: NOW, email: "own-coder@example.test" }, // pii-ok
      }),
    );
    const call = (recordProbedHome.mock.calls as unknown as Array<[{ home?: string }]>)[0]?.[0];
    expect(call?.home).toBeUndefined();
  });
});

describe("signing a home in again, or for the first time", () => {
  const place =
    (launches: AcpLaunch[], os: "linux" | "windows" = "linux") =>
    () => ({
      facts: { os, wsl: false, shell: "sh", connected: true, relay: "unix" as const },
      paths: POSIX_PATHS,
      home: async () => ACCOUNT_HOME,
      findCli: async () => "/home/user/.local/bin/agy",
      run: vi.fn(),
      transport: {
        open: async (launch: AcpLaunch) => {
          launches.push(launch);
          return makeChannel();
        },
      },
    });

  it("starts sign-in in a home the store keeps an account for, with no agent on it", async () => {
    const launches: AcpLaunch[] = [];
    const result = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-wsl", storeId: HOME_STORE },
      {
        now: () => NOW,
        readMachine: (name) => MACHINES.find((m) => m.name === name),
        listHarnesses: () => [],
        store: () => storeWith({ [HOME_ID]: account("node-wsl", HOME) }),
        placeFor: place(launches),
      },
    );
    expect(result).toMatchObject({ ok: true, status: "started", storeId: HOME_STORE });
    expect(launches[0]?.env?.HOME).toBe(`${ACCOUNT_HOME}/${HOME}`);
  });

  it("starts a new home only on the operator's explicit add, and never copies anything into it", async () => {
    const launches: AcpLaunch[] = [];
    const deps = {
      now: () => NOW,
      readMachine: (name: string) => MACHINES.find((m) => m.name === name),
      listHarnesses: () => [],
      store: () => storeWith({}),
      placeFor: place(launches),
    };
    const refused = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-wsl", storeId: HOME_STORE },
      deps,
    );
    expect(refused).toMatchObject({ ok: false, code: "invalid_store" });
    expect(launches).toHaveLength(0);

    const added = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-wsl", storeId: HOME_STORE, create: true },
      deps,
    );
    expect(added).toMatchObject({ ok: true, status: "started", storeId: HOME_STORE });
    // One process, the CLI's own sign-in in the new home: no copy, no move, no script.
    expect(launches).toHaveLength(1);
    expect(launches[0]?.args).toEqual(["login"]);
  });

  it("refuses an explicit add on Windows", async () => {
    const launches: AcpLaunch[] = [];
    const result = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-win", storeId: HOME_STORE, create: true },
      {
        now: () => NOW,
        readMachine: (name) => MACHINES.find((m) => m.name === name),
        listHarnesses: () => [],
        store: () => storeWith({}),
        placeFor: place(launches, "windows"),
      },
    );
    expect(result).toMatchObject({ ok: false, code: "invalid_store" });
    expect(launches).toHaveLength(0);
  });
});

/** A routing table, pools and redirects that name nothing. */
const NO_REFERENCES = {
  readTable: () => ({}),
  listPools: () => [],
  readRedirects: () => ({ profiles: new Map<string, string>(), modelRefs: new Map<string, string>() }),
};

/** A chain entry pinned to the home's account. */
const HOME_ENTRY = `google-antigravity/gemini-3-pro@${HOME_ID}`;

describe("forgetting a sign-in home", () => {
  function deps(overrides: Partial<ForgetSignInHomeDeps> = {}): ForgetSignInHomeDeps & {
    deleteProfile: ReturnType<typeof vi.fn>;
  } {
    return {
      readMachine: (name) => MACHINES.find((m) => m.name === name),
      listHarnesses: () => [],
      liveSessionsOn: () => [],
      store: () => storeWith({ [HOME_ID]: account("node-wsl", HOME) }),
      deleteProfile: vi.fn(async () => ({ status: "deleted" })),
      ...overrides,
      references: { ...NO_REFERENCES, ...overrides.references },
    } as ForgetSignInHomeDeps & {
      deleteProfile: ReturnType<typeof vi.fn>;
    };
  }

  it("drops the home's account when nothing uses it", async () => {
    const d = deps();
    const result = await forgetSignInHome({ harness: "antigravity", machine: "dev-wsl", home: HOME }, d);
    expect(result).toEqual({ ok: true, profileId: HOME_ID });
    expect(d.deleteProfile).toHaveBeenCalledWith(HOME_ID);
  });

  it("takes the home's switches, rest and parking with its account, so a home added again starts on its defaults", () => {
    // What deleteAuthProfile's locked write runs on every save: a removed account's switches go with it.
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [HOME_ID]: account("node-wsl", HOME) },
      agentUse: { [HOME_ID]: { allowed: true, by: "operator", at: "2026-12-21T18:00:00.000Z" } },
      usageStats: { [HOME_ID]: { usageCooldownUntil: NOW + 1 } },
      operatorDisabled: { [HOME_ID]: { setAt: NOW } },
    };
    delete store.profiles[HOME_ID];
    reconcileAuthProfileStoreReferences(store);
    expect(store.agentUse?.[HOME_ID]).toBeUndefined();
    expect(store.usageStats?.[HOME_ID]).toBeUndefined();
    expect(store.operatorDisabled?.[HOME_ID]).toBeUndefined();
  });

  it("refuses while an agent runs in it, a pool lists it or a session is open on it, naming each", async () => {
    const d = deps({
      listHarnesses: () => [harnessRow("agy-c", "dev-wsl", HOME), harnessRow("agy-own", "dev-wsl", null)],
      references: {
        listPools: () => [
          { id: "p1", name: "Coders", accountOrder: [], harnessSignInRefs: [HOME_ID] },
          { id: "p2", name: "Other", accountOrder: [], harnessSignInRefs: ["google-antigravity:node-wsl"] },
        ],
      },
      liveSessionsOn: (target) => (target.nodeId === "node-wsl" && target.home === HOME ? ["agent:agy-c:acp:1"] : []),
    });
    const result = await forgetSignInHome({ harness: "antigravity", machine: "dev-wsl", home: HOME }, d);
    expect(result).toMatchObject({
      ok: false,
      code: "home_in_use",
      usedBy: { agents: ["agy-c"], pools: ["Coders"], sessions: ["agent:agy-c:acp:1"] },
    });
    expect(d.deleteProfile).not.toHaveBeenCalled();
  });

  // D-1221: refuse and name the fix, to whoever asked; never unlist, move or end anything for them.
  it.each([
    [
      "an agent's harness row bound to the home",
      { listHarnesses: () => [harnessRow("agy-c", "dev-wsl", HOME)] },
      { agents: ["agy-c"] },
      /agents agy-c run in it: move them to another home first/u,
    ],
    [
      "a pool naming it among its sign-ins",
      {
        references: { listPools: () => [{ id: "p1", name: "Coders", accountOrder: [], harnessSignInRefs: [HOME_ID] }] },
      },
      { pools: ["Coders"] },
      /pools Coders list it: take it out of them first/u,
    ],
    [
      "a pool naming it in its account order",
      { references: { listPools: () => [{ id: "p2", name: "Ordered", accountOrder: [HOME_ID] }] } },
      { pools: ["Ordered"] },
      /pools Ordered list it/u,
    ],
    [
      "a pool whose sign-in list cannot be read",
      {
        references: {
          listPools: () => [{ id: "p3", name: "Broken", accountOrder: [], harnessSignInRefsError: "unreadable" }],
        },
      },
      { pools: ["Broken"] },
      /pools Broken list it/u,
    ],
    [
      "a routing rule and the default chain naming it",
      {
        references: {
          readTable: () => ({
            rules: [{ id: "coding", use: { models: [HOME_ENTRY] } }],
            default: { models: [HOME_ENTRY] },
          }),
        },
      },
      { routing: ["rule coding", "default chain"] },
      /routing \(rule coding, default chain\) names it: remove those entries first/u,
    ],
    [
      "a named routing list no rule uses (an agent's routing profile, say)",
      { references: { readTable: () => ({ lists: { "agy-profile": { models: ["x/y", HOME_ENTRY] } } }) } },
      { routing: ["list agy-profile"] },
      /routing \(list agy-profile\) names it: remove those entries first/u,
    ],
    [
      "another harness agent's allowed models naming it",
      { listHarnesses: () => [{ ...harnessRow("agy-other", "dev-wsl", "other-home"), models: [HOME_ENTRY] }] },
      { agentModels: ["agy-other"] },
      /agents agy-other name it in their models: change their model first/u,
    ],
    [
      "another harness agent's chosen model naming it",
      { listHarnesses: () => [{ ...harnessRow("agy-other", "dev-wsl", "other-home"), model: HOME_ENTRY }] },
      { agentModels: ["agy-other"] },
      /agents agy-other name it in their models/u,
    ],
    [
      "a migration redirect to it",
      {
        references: {
          readRedirects: () => ({
            profiles: new Map([["google-antigravity:old", HOME_ID]]),
            modelRefs: new Map<string, string>(),
          }),
        },
      },
      { redirects: 1 },
      /1 migration redirect\(s\) name it: remove them first/u,
    ],
    [
      "a model-reference redirect naming it",
      {
        references: {
          readRedirects: () => ({
            profiles: new Map<string, string>(),
            modelRefs: new Map([["google-antigravity/old-model", HOME_ENTRY]]),
          }),
        },
      },
      { redirects: 1 },
      /migration redirect/u,
    ],
    [
      "a live session settled on it",
      { liveSessionsOn: (t: { nodeId: string; home: string }) => (t.home === HOME ? ["agent:x:acp:1"] : []) },
      { sessions: ["agent:x:acp:1"] },
      /1 session\(s\) are open on it: end them first/u,
    ],
  ] as Array<[string, Partial<ForgetSignInHomeDeps>, Record<string, unknown>, RegExp]>)(
    "refuses while %s, naming it and the fix, and changes nothing",
    async (_name, overrides, usedBy, fix) => {
      const d = deps(overrides);
      const result = await forgetSignInHome({ harness: "antigravity", machine: "dev-wsl", home: HOME }, d);
      expect(result).toMatchObject({ ok: false, code: "home_in_use", usedBy });
      expect(result.ok ? "" : result.message).toMatch(fix);
      expect(result.ok ? "" : result.message).toContain("was not forgotten, and nothing was changed");
      expect(d.deleteProfile).not.toHaveBeenCalled();
    },
  );

  it("refuses when the routing rules cannot be read, rather than guess", async () => {
    const d = deps({
      references: {
        readTable: () => {
          throw new Error("unreadable");
        },
      },
    });
    expect(await forgetSignInHome({ harness: "antigravity", machine: "dev-wsl", home: HOME }, d)).toMatchObject({
      ok: false,
      code: "store_unavailable",
    });
    expect(d.deleteProfile).not.toHaveBeenCalled();
  });

  it("answers not_found for a home Arc keeps no account for, and refuses a non-home name", async () => {
    expect(
      await forgetSignInHome(
        { harness: "antigravity", machine: "dev-wsl", home: HOME },
        deps({ store: () => storeWith({}) }),
      ),
    ).toMatchObject({ ok: false, code: "not_found" });
    expect(
      await forgetSignInHome({ harness: "antigravity", machine: "dev-wsl", home: "../etc" }, deps()),
    ).toMatchObject({ ok: false, code: "invalid_home" });
  });
});
