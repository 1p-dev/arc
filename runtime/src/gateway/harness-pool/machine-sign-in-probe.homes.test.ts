import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POSIX_PATHS } from "../../acp/harness-client/place/posix.js";
import type { AcpChannel, AcpLaunch } from "../../acp/harness-client/transport.js";
import type { AgentHarnessRow } from "../../agents/agent-harness/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { MachineRecord } from "../../machines/types.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { resetMachineFreshnessForTests } from "./machine-sessions.js";
import {
  clearSignInProbeCache,
  listHarnessMachineSignIns,
  probeSignInHome,
  recheckSignInIdentity,
  refreshHarnessMachineSignIns,
} from "./machine-sign-in-probe.js";
import { clearActiveReauthsForTests, startHarnessMachineSignInReauth } from "./machine-sign-in-reauth.js";

const NOW = Date.UTC(2026, 11, 14, 15, 0, 0);
const ACCOUNT_HOME = "/home/user";
const HOME_DIR = "agy2-home";
const HOME_STORE = `home:${HOME_DIR}`;

const HOME_ENV = {
  HOME: `${ACCOUNT_HOME}/${HOME_DIR}`,
  GIT_CONFIG_GLOBAL: `${ACCOUNT_HOME}/.gitconfig`,
  XDG_CONFIG_HOME: `${ACCOUNT_HOME}/.config`,
  XDG_CACHE_HOME: `${ACCOUNT_HOME}/.cache`,
  XDG_DATA_HOME: `${ACCOUNT_HOME}/.local/share`,
};

const MACHINES: MachineRecord[] = [
  { name: "dev-wsl", kind: "sidekick", nodeId: "node-wsl", setup: [], notes: "" },
  { name: "dev-win", kind: "sidekick", nodeId: "node-win", setup: [], notes: "" },
];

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
];

type ProbeCall = { nodeId: string; argv: readonly string[]; env?: Readonly<Record<string, string>> };

/** A POSIX place answering each home's status with its own email. */
function posixPlaceFor(calls: ProbeCall[]) {
  return (computer: { name: string; nodeId: string }) => ({
    facts: { os: "linux" as const, wsl: false, shell: "sh", connected: true, relay: "unix" as const },
    paths: POSIX_PATHS,
    home: async () => ACCOUNT_HOME,
    findCli: async () => "/home/user/.local/bin/agy",
    run: async (
      command: { argv: readonly [string, ...string[]] } | { script: string; args: readonly string[] },
      opts: { env?: Readonly<Record<string, string>> },
    ) => {
      if (!("argv" in command)) {
        throw new Error("unexpected script call");
      }
      calls.push({ nodeId: computer.nodeId, argv: command.argv, env: opts.env });
      const who = opts.env?.HOME ? "home-coder" : "own-coder";
      return { code: 0, answer: `Signed in as ${who}@example.test\nPlan: Google AI Ultra\n` }; // pii-ok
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

describe("sign-in probe per sign-in home", () => {
  it("lists the default store and the home's store apart, each with only its own agents and env", async () => {
    const calls: ProbeCall[] = [];
    const deps = {
      now: () => NOW,
      listMachines: () => MACHINES,
      listHarnesses: () => [harnessRow("agy-own", "dev-wsl", null), harnessRow("agy-home", "dev-wsl", HOME_DIR)],
      listNodes: () => NODES,
      store: (): AuthProfileStore => ({ version: 1, profiles: {} }),
      placeFor: posixPlaceFor(calls),
    };

    const refreshed = await refreshHarnessMachineSignIns({ harness: "antigravity" }, deps);
    expect(refreshed.signIns).toHaveLength(2);
    const own = refreshed.signIns.find((entry) => entry.storeId === "default");
    const inHome = refreshed.signIns.find((entry) => entry.storeId === HOME_STORE);
    expect(own).toMatchObject({
      id: "dev-wsl:default",
      agentIds: ["agy-own"],
      email: "own-coder@example.test", // pii-ok
      signedIn: true,
    });
    expect(own?.home).toBeUndefined();
    expect(inHome).toMatchObject({
      id: `dev-wsl:${HOME_STORE}`,
      home: HOME_DIR,
      label: `Home ~/${HOME_DIR}`,
      agentIds: ["agy-home"],
      email: "home-coder@example.test", // pii-ok
      signedIn: true,
      reauthAllowed: true,
    });

    expect(calls).toHaveLength(2);
    const ownCall = calls.find((call) => !call.env?.HOME);
    const homeCall = calls.find((call) => call.env?.HOME);
    expect(ownCall?.argv.slice(1)).toEqual(["login", "--status"]);
    expect(ownCall?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    expect(homeCall?.argv.slice(1)).toEqual(["login", "--status"]);
    expect(homeCall?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...HOME_ENV });

    // The cached list keeps each store's own email: the caches do not cross.
    const listed = await listHarnessMachineSignIns({ harness: "antigravity" }, { ...deps, now: () => NOW + 10_000 });
    expect(listed.signIns.find((entry) => entry.storeId === "default")?.email).toBe("own-coder@example.test"); // pii-ok
    expect(listed.signIns.find((entry) => entry.storeId === HOME_STORE)?.email).toBe("home-coder@example.test"); // pii-ok
    expect(calls).toHaveLength(2);
  });

  it("lists only the home's store on a computer with only a home agent and no stored default account", async () => {
    const calls: ProbeCall[] = [];
    const refreshed = await refreshHarnessMachineSignIns(
      { harness: "antigravity" },
      {
        now: () => NOW,
        listMachines: () => MACHINES,
        listHarnesses: () => [harnessRow("agy-home", "dev-wsl", HOME_DIR)],
        listNodes: () => NODES,
        store: (): AuthProfileStore => ({ version: 1, profiles: {} }),
        placeFor: posixPlaceFor(calls),
      },
    );
    expect(refreshed.signIns.map((entry) => entry.storeId)).toEqual([HOME_STORE]);
    expect(refreshed.signIns[0]).toMatchObject({ home: HOME_DIR, agentIds: ["agy-home"] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.env).toMatchObject(HOME_ENV);
  });

  it("runs harness_setup's read of a home with that home's env and agy's own updater off", async () => {
    const calls: ProbeCall[] = [];
    const recordProbedHome = vi.fn(async () => undefined);
    const probed = await probeSignInHome(
      { harness: "antigravity", machineName: "dev-wsl", nodeId: "node-wsl", home: HOME_DIR },
      { now: () => NOW, placeFor: posixPlaceFor(calls), recordProbedHome },
    );
    expect(probed).toEqual({ signedIn: true, email: "home-coder@example.test", readAt: NOW }); // pii-ok
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv.slice(1)).toEqual(["login", "--status"]);
    expect(calls[0]?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...HOME_ENV });
  });
});

describe("sign-in re-auth per sign-in home", () => {
  it("starts agy login with the home's env when an agent uses that home", async () => {
    const launches: AcpLaunch[] = [];
    const result = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-wsl", storeId: HOME_STORE },
      {
        now: () => NOW,
        readMachine: (name) => MACHINES.find((m) => m.name === name),
        listHarnesses: () => [harnessRow("agy-home", "dev-wsl", HOME_DIR)],
        placeFor: () => ({
          facts: { os: "linux", wsl: false, shell: "sh", connected: true, relay: "unix" },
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
        }),
      },
    );
    expect(result).toMatchObject({ ok: true, status: "started", storeId: HOME_STORE, nodeId: "node-wsl" });
    expect(launches).toHaveLength(1);
    expect(launches[0]?.command).toBe("/home/user/.local/bin/agy");
    expect(launches[0]?.args).toEqual(["login"]);
    expect(launches[0]?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...HOME_ENV });
  });

  it("names a home by where it is in its started message, and the account's own store as before", async () => {
    const reauth = (storeId: string, rows: AgentHarnessRow[]) =>
      startHarnessMachineSignInReauth(
        { harness: "antigravity", machine: "dev-wsl", storeId },
        {
          now: () => NOW,
          readMachine: (name) => MACHINES.find((m) => m.name === name),
          listHarnesses: () => rows,
          placeFor: () => ({
            facts: { os: "linux", wsl: false, shell: "sh", connected: true, relay: "unix" },
            paths: POSIX_PATHS,
            home: async () => ACCOUNT_HOME,
            findCli: async () => "/home/user/.local/bin/agy",
            run: vi.fn(),
            transport: { open: async () => makeChannel() },
          }),
        },
      );
    expect(await reauth(HOME_STORE, [harnessRow("agy-home", "dev-wsl", HOME_DIR)])).toMatchObject({
      ok: true,
      message:
        "Opened browser sign-in for Antigravity CLI (~/agy2-home) on dev-wsl. Complete sign-in there to refresh status.",
    });
    await clearActiveReauthsForTests();
    expect(await reauth("default", [harnessRow("agy-own", "dev-wsl", null)])).toMatchObject({
      ok: true,
      message:
        "Opened browser sign-in for Antigravity CLI (default) on dev-wsl. Complete sign-in there to refresh status.",
    });
  });

  it("refuses a home no agent uses, and any home on Windows, as invalid_store without touching the computer", async () => {
    const findCli = vi.fn();
    const open = vi.fn();
    const unused = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-wsl", storeId: HOME_STORE },
      {
        readMachine: (name) => MACHINES.find((m) => m.name === name),
        listHarnesses: () => [harnessRow("agy-own", "dev-wsl", null), harnessRow("agy-other", "dev-wsl", "agy9-home")],
        store: () => ({ profiles: {} }),
        placeFor: () => ({
          facts: { os: "linux", wsl: false, shell: "sh", connected: true, relay: "unix" },
          paths: POSIX_PATHS,
          home: async () => ACCOUNT_HOME,
          findCli,
          run: vi.fn(),
          transport: { open },
        }),
      },
    );
    expect(unused).toMatchObject({ ok: false, code: "invalid_store" });

    const onWindows = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-win", storeId: HOME_STORE },
      {
        readMachine: (name) => MACHINES.find((m) => m.name === name),
        listHarnesses: () => [harnessRow("agy-win", "dev-win", HOME_DIR)],
        placeFor: () => ({
          facts: { os: "windows", wsl: false, shell: "cmd", connected: true, relay: "pipe" },
          home: async () => "C:\\Users\\test",
          findCli,
          run: vi.fn(),
          transport: { open },
        }),
      },
    );
    expect(onWindows).toMatchObject({ ok: false, code: "invalid_store" });
    expect(findCli).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});

describe("a start's identity recheck after a restore", () => {
  it("reads the store fresh, past the cache, and records the email it saw", async () => {
    const calls: ProbeCall[] = [];
    const recordProbedHome = vi.fn(async () => undefined);
    const deps = { now: () => NOW, placeFor: posixPlaceFor(calls), recordProbedHome };
    const target = { harness: "antigravity", machineName: "dev-wsl", nodeId: "node-wsl", home: HOME_DIR };
    expect(await recheckSignInIdentity(target, deps)).toBe("checked");
    expect(await recheckSignInIdentity(target, deps)).toBe("checked");
    // Two starts, two reads: a recheck never answers from the cache.
    expect(calls).toHaveLength(2);
    expect(calls[0]?.env).toMatchObject(HOME_ENV);
    expect(recordProbedHome).toHaveBeenCalledWith(
      expect.objectContaining({
        home: HOME_DIR,
        change: { kind: "probed", begunAt: NOW, email: "home-coder@example.test" }, // pii-ok
      }),
    );
  });

  it("is unreachable when the computer is not connected or the sign-in is not read", async () => {
    expect(
      await recheckSignInIdentity(
        { harness: "antigravity", machineName: "dev-wsl", nodeId: "node-wsl" },
        { now: () => NOW, nodeRegistry: { get: () => undefined, invoke: vi.fn() } as never },
      ),
    ).toBe("unreachable");
    const signedOut = (computer: { name: string; nodeId: string }) => ({
      ...posixPlaceFor([])(computer),
      run: async () => ({ code: 1, answer: "Not signed in\n" }),
    });
    expect(
      await recheckSignInIdentity(
        { harness: "antigravity", machineName: "dev-wsl", nodeId: "node-wsl", home: HOME_DIR },
        { now: () => NOW, placeFor: signedOut, recordProbedHome: vi.fn(async () => undefined) },
      ),
    ).toBe("unreachable");
  });
});
