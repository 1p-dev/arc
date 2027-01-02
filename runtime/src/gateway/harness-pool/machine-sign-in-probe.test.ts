import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpChannel, AcpLaunch } from "../../acp/harness-client/transport.js";
import type { AgentHarnessRow } from "../../agents/agent-harness/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { applyMachineSignIn } from "../../agents/harnesses/machine-sign-in-account.js";
import { ANTIGRAVITY_HARNESS } from "../../canon/harnesses/antigravity.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, MACHINE_SIGN_IN_METADATA } from "../../canon/machine-sign-in.js";
import type { MachineRecord } from "../../machines/types.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { projectScopeOf } from "../method-project-scope.js";
import { authorizeOperatorScopesForMethod, isAdminOnlyMethod, isReadMethod, isWriteMethod } from "../method-scopes.js";
import { resolvePlatformCallerTier } from "../platform-caller.js";
import { harnessesHandlers } from "../server-methods/harnesses.js";
import type { GatewayClient } from "../server-methods/types.js";
import { getMachineLimitHits, recordMachineQuotaExhausted, resetMachineFreshnessForTests } from "./machine-sessions.js";
import {
  clearSignInProbeCache,
  listHarnessMachineSignIns,
  type MachineSignInProbeDeps,
  ownSignInStoreEnv,
  parseAgyLoginStatus,
  refreshHarnessMachineSignIns,
} from "./machine-sign-in-probe.js";
import {
  clearActiveReauthsForTests,
  isHarnessMachineReauthInProgress,
  startHarnessMachineSignInReauth,
} from "./machine-sign-in-reauth.js";

const NOW = Date.UTC(2026, 11, 14, 15, 0, 0);

const AGENT_CLIENT: GatewayClient = {
  connect: {
    client: {
      id: "gateway-client",
      displayName: "agent-tool",
      mode: "backend",
      version: "1.0.0",
      platform: "node",
    },
  } as GatewayClient["connect"],
  connId: "conn-agent",
  clientIp: "127.0.0.1",
};

const OPERATOR_CLIENT: GatewayClient = {
  connect: {
    client: {
      id: "player-one-control-ui",
      displayName: "admin-ui",
      mode: "webchat",
      version: "1.0.0",
      platform: "web",
    },
  } as GatewayClient["connect"],
  connId: "conn-operator",
  clientIp: "127.0.0.1",
};

const MACHINES: MachineRecord[] = [
  { name: "dev-wsl", kind: "sidekick", nodeId: "node-wsl", setup: [], notes: "" },
  { name: "dev-win", kind: "sidekick", nodeId: "node-win", setup: [], notes: "" },
  {
    name: "build-ssh",
    kind: "ssh",
    address: { host: "b.example.test", port: 22, user: "u", keyRef: "vault:k" },
    setup: [],
    notes: "",
  },
];

const HARNESSES: AgentHarnessRow[] = [
  {
    agentId: "agy-wsl",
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
  },
  {
    agentId: "agy-win",
    harness: "antigravity",
    machine: "dev-win",
    reach: "computer",
    readOnly: false,
    model: null,
    models: [],
    effort: null,
    mcpServers: [],
    routingProfile: null,
    modelSetBy: null,
  },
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
    displayName: "Workstation Win",
    platform: "windows",
    caps: ["sidekick:full-access"],
    commands: ["shell.run"],
    paired: true,
    connected: true,
  },
];

beforeEach(() => {
  clearSignInProbeCache();
  resetMachineFreshnessForTests();
});

afterEach(async () => {
  await clearActiveReauthsForTests();
  clearSignInProbeCache();
  resetMachineFreshnessForTests();
});

describe("harnesses.signIns.* & Antigravity multi-store probe/reauth (T-1214)", () => {
  it("classifies list/refresh as READ and reauth as ADMIN, all instance-wide", () => {
    for (const method of ["harnesses.signIns.list", "harnesses.signIns.refresh"]) {
      expect(method in harnessesHandlers, method).toBe(true);
      expect(isReadMethod(method), method).toBe(true);
      expect(isAdminOnlyMethod(method), method).toBe(false);
      expect(authorizeOperatorScopesForMethod(method, ["operator.read"]), method).toEqual({ allowed: true });
      expect(projectScopeOf(method), method).toEqual({ scope: "instance" });
    }
    expect("harnesses.signIns.reauth" in harnessesHandlers).toBe(true);
    expect(isAdminOnlyMethod("harnesses.signIns.reauth")).toBe(true);
    expect(isReadMethod("harnesses.signIns.reauth")).toBe(false);
    expect(authorizeOperatorScopesForMethod("harnesses.signIns.reauth", ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(projectScopeOf("harnesses.signIns.reauth")).toEqual({ scope: "instance" });
  });

  it("parses plain-text, JSON, signed-out, and error agy login --status outputs without leaking stderr", () => {
    expect(
      parseAgyLoginStatus({
        code: 0,
        answer: "Signed in as coder-a@example.test\nPlan: Google AI Ultra\n", // pii-ok
      }),
    ).toEqual({
      signedIn: true,
      email: "coder-a@example.test", // pii-ok
      plan: "Google AI Ultra",
      probeStatus: "ok",
    });

    expect(
      parseAgyLoginStatus({
        code: 0,
        answer: JSON.stringify({ signedIn: true, email: "coder-b@example.test", plan: "Google AI Pro" }), // pii-ok
      }),
    ).toEqual({
      signedIn: true,
      email: "coder-b@example.test", // pii-ok
      plan: "Google AI Pro",
      probeStatus: "ok",
    });

    expect(parseAgyLoginStatus({ code: 1, answer: "Not signed in" })).toEqual({
      signedIn: false,
      email: null,
      probeStatus: "ok",
    });

    const err = parseAgyLoginStatus({ code: 2, answer: "", stderr: "sensitive-raw-stderr-value" });
    expect(err.probeStatus).toBe("error");
    expect(err.probeError).not.toContain("sensitive-raw-stderr-value");
  });

  it("probes POSIX default store and Windows isolated file store only (never the desktop store) with 60s refresh floor", async () => {
    const calls: Array<{ nodeId: string; argv: readonly string[]; env?: Readonly<Record<string, string>> }> = [];
    const placeFor = (computer: { name: string; nodeId: string }) => ({
      facts: {
        os: computer.nodeId === "node-win" ? ("windows" as const) : ("linux" as const),
        wsl: false,
        shell: "sh",
        connected: true,
        relay: "unix" as const,
      },
      findCli: async () => (computer.nodeId === "node-win" ? "C:\\agy\\agy.exe" : "/home/user/.local/bin/agy"),
      run: async (
        command: { argv: readonly [string, ...string[]] } | { script: string; args: readonly string[] },
        opts: { env?: Readonly<Record<string, string>> },
      ) => {
        if (!("argv" in command)) {
          throw new Error("unexpected script call");
        }
        calls.push({ nodeId: computer.nodeId, argv: command.argv, env: opts.env });
        if (computer.nodeId === "node-wsl") {
          return { code: 0, answer: "Signed in as wsl-coder@example.test\nPlan: Google AI Ultra\n" }; // pii-ok
        }
        if (opts.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1") {
          throw new Error("desktop app store must never be probed on Windows (D-1215)");
        }
        return { code: 0, answer: "Signed in as win-coder@example.test\nPlan: Google AI Ultra\n" }; // pii-ok
      },
    });

    // Record 2 distinct outage windows today on node-wsl (with a duplicate coder hit in window 1
    // that must NOT double-count) and 1 outage yesterday on node-win.
    const hit1 = recordMachineQuotaExhausted({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: "node-wsl",
      until: NOW + 60_000,
      now: NOW - 10_000,
    });
    const hit1Dup = recordMachineQuotaExhausted({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: "node-wsl",
      until: NOW + 75_000,
      now: NOW - 8_000,
    });
    const hit2 = recordMachineQuotaExhausted({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: "node-wsl",
      until: NOW + 180_000,
      now: NOW - 5_000,
    });
    expect(hit1.shouldNotifyAssigner).toBe(true);
    expect(hit1Dup.shouldNotifyAssigner).toBe(false);
    expect(hit2.shouldNotifyAssigner).toBe(true);
    recordMachineQuotaExhausted({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: "node-win",
      storeId: "file",
      until: NOW - 86_400_000,
      now: NOW - 86_400_000,
    });
    expect(getMachineLimitHits(GOOGLE_ANTIGRAVITY_PROVIDER, "node-wsl", "default", NOW)).toEqual({
      limitHitsToday: 2,
      lastLimitHitAt: NOW - 5_000,
    });
    // Yesterday's hit rolls over to 0 today while preserving lastLimitHitAt.
    expect(getMachineLimitHits(GOOGLE_ANTIGRAVITY_PROVIDER, "node-win", "file", NOW)).toEqual({
      limitHitsToday: 0,
      lastLimitHitAt: NOW - 86_400_000,
    });

    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "google-antigravity:node-wsl": {
          type: "machine",
          provider: "google-antigravity",
          nodeId: "node-wsl",
          status: "signed-in",
          statusAt: NOW,
          metadata: { [MACHINE_SIGN_IN_METADATA.plan]: "Google AI Ultra" },
        },
      },
    };

    const refreshed = await refreshHarnessMachineSignIns(
      { harness: "antigravity" },
      {
        now: () => NOW,
        listMachines: () => MACHINES,
        listHarnesses: () => HARNESSES,
        listNodes: () => NODES,
        store: () => store,
        placeFor,
      },
    );

    expect(calls).toHaveLength(2);
    const winCalls = calls.filter((call) => call.nodeId === "node-win");
    expect(winCalls).toHaveLength(1);
    expect(winCalls.every((call) => call.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1")).toBe(true);
    // Its own updater off on every start (`spawnEnv`), on Windows and on Linux.
    expect(winCalls[0]?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" });
    expect(calls.find((call) => call.nodeId !== "node-win")?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    expect(refreshed.signIns).toEqual([
      expect.objectContaining({
        id: "dev-wsl:default",
        storeId: "default",
        storeKind: "default-posix",
        isolated: true,
        reauthAllowed: true,
        signedIn: true,
        email: "wsl-coder@example.test", // pii-ok
        plan: "Google AI Ultra",
        probeStatus: "ok",
        agentIds: ["agy-wsl"],
        limitHitsToday: 2,
      }),
      expect.objectContaining({
        id: "dev-win:file",
        storeId: "file",
        storeKind: "isolated-file",
        isolated: true,
        reauthAllowed: true,
        signedIn: true,
        email: "win-coder@example.test", // pii-ok
        plan: "Google AI Ultra",
        probeStatus: "ok",
        agentIds: ["agy-win"],
        limitHitsToday: 0,
      }),
    ]);
    expect(refreshed.signIns.some((entry) => entry.storeId === "desktop")).toBe(false);

    // Inside 60s refresh floor: refresh returns cached without invoking Sidekick again.
    await refreshHarnessMachineSignIns(
      { harness: "antigravity" },
      {
        now: () => NOW + 10_000,
        listMachines: () => MACHINES,
        listHarnesses: () => HARNESSES,
        listNodes: () => NODES,
        store: () => store,
        placeFor,
      },
    );
    expect(calls).toHaveLength(2);

    // Cached list read never invokes Sidekick while fresh.
    const listed = await listHarnessMachineSignIns(
      { harness: "antigravity" },
      {
        now: () => NOW + 20_000,
        listMachines: () => MACHINES,
        listHarnesses: () => HARNESSES,
        listNodes: () => NODES,
        store: () => store,
        placeFor,
      },
    );
    expect(listed.signIns).toHaveLength(2);
    expect(listed.signIns.some((entry) => entry.storeId === "desktop")).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("refuses interactive reauth on storeId 'desktop' (any case) without ever touching Sidekick", async () => {
    const findCli = vi.fn();
    const open = vi.fn();
    for (const storeId of ["desktop", "DESKTOP"]) {
      const result = await startHarnessMachineSignInReauth(
        { harness: "antigravity", machine: "dev-win", storeId },
        {
          readMachine: (name) => MACHINES.find((m) => m.name === name),
          placeFor: () => ({
            facts: { os: "windows", wsl: false, shell: "cmd", connected: true, relay: "pipe" },
            findCli,
            run: vi.fn(),
            transport: { open },
          }),
        },
      );
      expect(result).toMatchObject({ ok: false, code: "desktop_store_forbidden" });
    }
    expect(findCli).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("refuses storeId 'default' on Windows (invalid_store) and refuses unknown OS (unknown_platform)", async () => {
    const findCli = vi.fn();
    const open = vi.fn();
    const wrongStore = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-win", storeId: "default" },
      {
        readMachine: (name) => MACHINES.find((m) => m.name === name),
        placeFor: () => ({
          facts: { os: "windows", wsl: false, shell: "cmd", connected: true, relay: "pipe" },
          findCli,
          run: vi.fn(),
          transport: { open },
        }),
      },
    );
    expect(wrongStore).toMatchObject({ ok: false, code: "invalid_store" });

    const unknownOs = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-win", storeId: "default" },
      {
        readMachine: (name) => MACHINES.find((m) => m.name === name),
        placeFor: () => ({
          facts: { os: "unknown", wsl: false, shell: "sh", connected: true, relay: "unix" },
          findCli,
          run: vi.fn(),
          transport: { open },
        }),
      },
    );
    expect(unknownOs).toMatchObject({ ok: false, code: "unknown_platform" });
    expect(findCli).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("lets only the operator confirm which account a sign-in is (harnesses.signIns.confirmIdentity)", async () => {
    // Manage scope: neither the software READ nor the WRITE tier, so a platform (software) caller is refused
    // `manage-is-a-persons` before any check, and it needs no row in the platform-caller tables.
    expect(isAdminOnlyMethod("harnesses.signIns.confirmIdentity")).toBe(true);
    expect(isReadMethod("harnesses.signIns.confirmIdentity")).toBe(false);
    expect(isWriteMethod("harnesses.signIns.confirmIdentity")).toBe(false);
    expect(resolvePlatformCallerTier("operator.admin")).toBeNull();
    expect(authorizeOperatorScopesForMethod("harnesses.signIns.confirmIdentity", ["operator.write"])).toMatchObject({
      allowed: false,
    });
    expect(projectScopeOf("harnesses.signIns.confirmIdentity")).toEqual({ scope: "instance" });
    let response: { ok: boolean; payload?: unknown } | undefined;
    await harnessesHandlers["harnesses.signIns.confirmIdentity"]({
      params: { harness: "antigravity", machine: "dev-win", storeId: "file" },
      respond: (ok: boolean, payload?: unknown) => {
        response = { ok, payload };
      },
      client: AGENT_CLIENT,
      context: {},
    } as unknown as Parameters<(typeof harnessesHandlers)["harnesses.signIns.confirmIdentity"]>[0]);
    expect(response).toMatchObject({ ok: false, payload: { code: "needs_operator_confirmation" } });
  });

  it("refuses non-operator callers and missing storeId on harnesses.signIns.reauth RPC", async () => {
    let response: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
    await harnessesHandlers["harnesses.signIns.reauth"]({
      params: { harness: "antigravity", machine: "dev-win", storeId: "file" },
      respond: (ok: boolean, payload?: unknown, error?: unknown) => {
        response = { ok, payload, error };
      },
      client: AGENT_CLIENT,
      context: {},
    } as unknown as Parameters<(typeof harnessesHandlers)["harnesses.signIns.reauth"]>[0]);

    expect(response?.ok).toBe(false);
    expect(response?.payload).toMatchObject({ code: "needs_operator_confirmation" });

    let missingStoreRes: { ok: boolean; error?: { code?: string; message?: string } } | undefined;
    await harnessesHandlers["harnesses.signIns.reauth"]({
      params: { harness: "antigravity", machine: "dev-win" },
      respond: (ok: boolean, _payload?: unknown, error?: { code?: string; message?: string }) => {
        missingStoreRes = { ok, error };
      },
      client: OPERATOR_CLIENT,
      context: {},
    } as unknown as Parameters<(typeof harnessesHandlers)["harnesses.signIns.reauth"]>[0]);

    expect(missingStoreRes?.ok).toBe(false);
    expect(missingStoreRes?.error?.message).toContain("storeId");
  });

  it("serializes concurrent Promise.all reauth calls (single launch) and releases reservation on startup failure", async () => {
    let resolveExit!: (code: number | null) => void;
    const launches: AcpLaunch[] = [];
    const makeChannel = (): AcpChannel => ({
      stdin: new WritableStream(),
      stdout: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
      exited: new Promise<number | null>((resolve) => {
        resolveExit = resolve;
      }),
      stop: async () => {},
    });

    // 1) Startup failure (cli_not_installed) clears reservation so a later call can proceed.
    const failed = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-win", storeId: "file" },
      {
        now: () => NOW,
        readMachine: (name: string) => MACHINES.find((m) => m.name === name),
        placeFor: () => ({
          facts: { os: "windows" as const, wsl: false, shell: "cmd", connected: true, relay: "pipe" as const },
          findCli: async () => undefined,
          run: vi.fn(),
          transport: { open: vi.fn() },
        }),
      },
    );
    expect(failed).toMatchObject({ ok: false, code: "cli_not_installed" });
    expect(isHarnessMachineReauthInProgress("antigravity", "node-win", "file")).toBe(false);

    // 2) Two simultaneous calls with a yielding findCli launch exactly one process.
    const concurrentDeps = {
      now: () => NOW,
      readMachine: (name: string) => MACHINES.find((m) => m.name === name),
      placeFor: () => ({
        facts: { os: "windows" as const, wsl: false, shell: "cmd", connected: true, relay: "pipe" as const },
        findCli: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return "C:\\agy\\agy.exe";
        },
        run: vi.fn(),
        transport: {
          open: async (launch: AcpLaunch) => {
            launches.push(launch);
            return makeChannel();
          },
        },
      }),
      onCompleted: vi.fn(),
      recordSignIn: vi.fn(async () => undefined),
    };

    const [first, second] = await Promise.all([
      startHarnessMachineSignInReauth({ harness: "antigravity", machine: "dev-win", storeId: "file" }, concurrentDeps),
      startHarnessMachineSignInReauth({ harness: "antigravity", machine: "dev-win", storeId: "file" }, concurrentDeps),
    ]);

    expect(launches).toHaveLength(1);
    expect([first, second]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ok: true, status: "started" }),
        expect.objectContaining({ ok: true, status: "already_running" }),
      ]),
    );

    resolveExit(0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(isHarnessMachineReauthInProgress("antigravity", "node-win", "file")).toBe(false);
  });

  it("starts interactive agy login on Windows 'file' store, deduplicates in-flight calls, and refreshes on exit 0", async () => {
    let resolveExit!: (code: number | null) => void;
    const launches: AcpLaunch[] = [];
    const onCompleted = vi.fn();
    const recordSignIn = vi.fn(async () => undefined);

    const makeChannel = (): AcpChannel => ({
      stdin: new WritableStream(),
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("https://sensitive-auth-url-must-never-be-returned"));
          controller.close();
        },
      }),
      exited: new Promise<number | null>((resolve) => {
        resolveExit = resolve;
      }),
      stop: async () => {},
    });

    const deps = {
      now: () => NOW,
      readMachine: (name: string) => MACHINES.find((m) => m.name === name),
      placeFor: () => ({
        facts: { os: "windows" as const, wsl: false, shell: "cmd", connected: true, relay: "pipe" as const },
        findCli: async () => "C:\\agy\\agy.exe",
        run: vi.fn(),
        transport: {
          open: async (launch: AcpLaunch) => {
            launches.push(launch);
            return makeChannel();
          },
        },
      }),
      onCompleted,
      recordSignIn,
    };

    const started = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-win", storeId: "file" },
      deps,
    );
    expect(started).toMatchObject({
      ok: true,
      status: "started",
      machine: "dev-win",
      nodeId: "node-win",
      storeId: "file",
    });
    expect(JSON.stringify(started)).not.toContain("sensitive-auth-url");
    expect(launches).toEqual([
      {
        command: "C:\\agy\\agy.exe",
        args: ["login"],
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
      },
    ]);
    expect(isHarnessMachineReauthInProgress("antigravity", "node-win", "file")).toBe(true);

    // Concurrent reauth returns already_running without spawning a second process.
    const dup = await startHarnessMachineSignInReauth(
      { harness: "antigravity", machine: "dev-win", storeId: "file" },
      deps,
    );
    expect(dup).toMatchObject({ ok: true, status: "already_running" });
    expect(launches).toHaveLength(1);

    // Process finishes with exit 0 -> clears in-flight state and calls onCompleted.
    resolveExit(0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(isHarnessMachineReauthInProgress("antigravity", "node-win", "file")).toBe(false);
    // Noted on its account before anything reads who it is now.
    expect(recordSignIn).toHaveBeenCalledWith(
      expect.objectContaining({ nodeId: "node-win", now: NOW, change: { kind: "signed-in-again" } }),
    );
    expect(recordSignIn.mock.invocationCallOrder[0]).toBeLessThan(onCompleted.mock.invocationCallOrder[0]);
    expect(onCompleted).toHaveBeenCalledWith({
      harness: "antigravity",
      machine: "dev-win",
      nodeId: "node-win",
      storeId: "file",
    });
  });

  it("surfaces profileId and customName from metadata.displayName for default and named homes", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [`${GOOGLE_ANTIGRAVITY_PROVIDER}:node-wsl`]: {
          type: "machine",
          provider: GOOGLE_ANTIGRAVITY_PROVIDER,
          nodeId: "node-wsl",
          email: "sam@example.com",
          status: "signed-in",
          statusAt: NOW - 1_000,
          metadata: {
            [MACHINE_SIGN_IN_METADATA.plan]: "Google AI Ultra",
            displayName: "Antigravity d1",
          },
        },
        [`${GOOGLE_ANTIGRAVITY_PROVIDER}:node-wsl~agy-d2`]: {
          type: "machine",
          provider: GOOGLE_ANTIGRAVITY_PROVIDER,
          nodeId: "node-wsl",
          home: "agy-d2",
          email: "alex@example.com",
          status: "signed-in",
          statusAt: NOW - 1_000,
          metadata: {
            [MACHINE_SIGN_IN_METADATA.plan]: "Google AI Ultra",
            displayName: "Antigravity d2",
          },
        },
      },
    };
    const harnessesWithHome: AgentHarnessRow[] = [
      ...HARNESSES,
      {
        ...HARNESSES[0],
        agentId: "agy-wsl-d2",
        signInHome: "agy-d2",
      },
    ];
    const listed = await listHarnessMachineSignIns(
      { harness: "antigravity" },
      {
        now: () => NOW,
        listMachines: () => MACHINES,
        listHarnesses: () => harnessesWithHome,
        listNodes: () => NODES.map((n) => ({ ...n, connected: false })),
        store: () => store,
      },
    );
    const byId = Object.fromEntries(listed.signIns.map((entry) => [entry.id, entry]));
    expect(byId["dev-wsl:default"]).toMatchObject({
      profileId: `${GOOGLE_ANTIGRAVITY_PROVIDER}:node-wsl`,
      customName: "Antigravity d1",
    });
    expect(byId["dev-wsl:home:agy-d2"]).toMatchObject({
      profileId: `${GOOGLE_ANTIGRAVITY_PROVIDER}:node-wsl~agy-d2`,
      customName: "Antigravity d2",
    });
    expect(byId["dev-win:file"]).toMatchObject({
      profileId: `${GOOGLE_ANTIGRAVITY_PROVIDER}:node-win`,
    });
    expect(byId["dev-win:file"]).not.toHaveProperty("customName");
  });
});

describe("the sign-in store a session starts on", () => {
  type Answer = { code: number; answer: string } | Error;

  function asked(answers: Answer[], platform = "windows", seenEmail?: string) {
    const envs: Array<Readonly<Record<string, string>> | undefined> = [];
    let now = NOW;
    const accounts: AuthProfileStore = {
      version: 1,
      profiles: {
        "google-antigravity:node-win": {
          type: "machine",
          provider: "google-antigravity",
          nodeId: "node-win",
          status: "signed-in",
          statusAt: NOW,
          ...(seenEmail ? { metadata: { [MACHINE_SIGN_IN_METADATA.seenEmail]: seenEmail } } : {}),
        },
      },
    };
    const deps: MachineSignInProbeDeps = {
      now: () => now,
      store: () => accounts,
      // The account writer's own rule, on the store above.
      recordProbedHome: async (params) => {
        applyMachineSignIn(accounts, params);
        return undefined;
      },
      placeFor: () => ({
        facts: {
          os: platform === "windows" ? ("windows" as const) : ("linux" as const),
          wsl: false,
          shell: "none",
          connected: true,
          relay: "pipe" as const,
        },
        findCli: async () => "C:\\agy\\agy.exe",
        run: async (_command: unknown, opts: { env?: Readonly<Record<string, string>> }) => {
          envs.push(opts.env);
          const answer = answers.shift();
          if (!answer || answer instanceof Error) {
            throw answer ?? new Error("asked too often");
          }
          return answer;
        },
      }),
    };
    const ask = () =>
      ownSignInStoreEnv(
        { definition: ANTIGRAVITY_HARNESS, machineName: "dev-win", nodeId: "node-win", platform },
        deps,
      );
    return { ask, envs, later: (ms: number) => (now += ms) };
  }

  const SIGNED_IN = { code: 0, answer: "Signed in as win-coder@example.test\n" }; // pii-ok
  const FILE_STORE = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" };

  it("is the coders' own on Windows when it holds a sign-in, and no other store is asked", async () => {
    const { ask, envs } = asked([SIGNED_IN]);
    expect(await ask()).toEqual(FILE_STORE);
    // The answer is the Machines tab's own, kept a few minutes: a second session asks nothing.
    expect(await ask()).toEqual(FILE_STORE);
    expect(envs).toEqual([{ ...ANTIGRAVITY_HARNESS.spawnEnv, ...FILE_STORE }]);
  });

  it.each<[string, Answer]>([
    ["is signed out", { code: 1, answer: "Not signed in" }],
    ["answers without naming an account", { code: 0, answer: "ok" }],
    ["cannot be read", new Error("the probe failed")],
  ])("is left to the CLI when the coders' own %s", async (_why, answer) => {
    const { ask } = asked([answer]);
    expect(await ask()).toBeUndefined();
  });

  it("stays the coders' own through a failed check when Arc has seen a sign-in there", async () => {
    const { ask } = asked([new Error("the probe failed")], "windows", "win-coder@example.test"); // pii-ok
    expect(await ask()).toEqual(FILE_STORE);
  });

  it("is left to the CLI once the coders' own says it is signed out, whatever Arc saw there before", async () => {
    const { ask } = asked([{ code: 1, answer: "Not signed in" }], "windows", "win-coder@example.test"); // pii-ok
    expect(await ask()).toBeUndefined();
  });

  it.each<[string, Answer]>([
    ["was signed out", { code: 1, answer: "Not signed in" }],
    ["named no account", { code: 0, answer: "ok" }],
  ])("is left to the CLI through a failed check when its last answer %s, a restart included", async (_why, last) => {
    const { ask, later } = asked([SIGNED_IN, last, new Error("the probe failed")]);
    expect(await ask()).toEqual(FILE_STORE);
    later(6 * 60_000);
    expect(await ask()).toBeUndefined();
    // The gateway starts again with nothing in memory.
    clearSignInProbeCache();
    expect(await ask()).toBeUndefined();
  });

  it("is the coders' own again through a failed check once the coder signed back in", async () => {
    const { ask, later } = asked([
      SIGNED_IN,
      { code: 1, answer: "Not signed in" },
      SIGNED_IN,
      new Error("the probe failed"),
    ]);
    for (const expected of [FILE_STORE, undefined, FILE_STORE, FILE_STORE]) {
      expect(await ask()).toEqual(expected);
      later(6 * 60_000);
    }
  });

  it("is found at a later ask once the coder signs in there", async () => {
    const { ask, later } = asked([{ code: 1, answer: "Not signed in" }, SIGNED_IN]);
    expect(await ask()).toBeUndefined();
    later(6 * 60_000);
    expect(await ask()).toEqual(FILE_STORE);
  });

  it("asks nothing on Linux, where one store serves the session already", async () => {
    const { ask, envs } = asked([], "linux");
    expect(await ask()).toBeUndefined();
    expect(envs).toEqual([]);
  });
});
