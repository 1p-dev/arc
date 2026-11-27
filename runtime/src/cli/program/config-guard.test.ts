import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEnv } from "../../runtime.js";

const loadAndMaybeMigrateDoctorConfigMock = vi.hoisted(() => vi.fn());
const readConfigFileSnapshotMock = vi.hoisted(() => vi.fn());
const pendingContainerLoadPathRepairMock = vi.hoisted(() => vi.fn());

vi.mock("../../commands/doctor-config-preflight.js", () => ({
  runDoctorConfigPreflight: loadAndMaybeMigrateDoctorConfigMock,
}));

vi.mock("../../config/config.js", () => ({
  readConfigFileSnapshot: readConfigFileSnapshotMock,
}));

vi.mock("../../config/container-bootstrap.js", () => ({
  pendingContainerLoadPathRepair: pendingContainerLoadPathRepairMock,
}));

const mockedModuleIds = [
  "../../commands/doctor-config-preflight.js",
  "../../config/config.js",
  "../../config/container-bootstrap.js",
];

function makeSnapshot() {
  return {
    exists: false,
    valid: true,
    issues: [],
    legacyIssues: [],
    path: "/tmp/1p.json",
  };
}

function makeRuntime() {
  return {
    error: vi.fn(),
    exit: vi.fn(),
  };
}

async function withCapturedStdout(run: () => Promise<void>): Promise<string> {
  const writes: string[] = [];
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  try {
    await run();
    return writes.join("");
  } finally {
    writeSpy.mockRestore();
  }
}

describe("ensureConfigReady", () => {
  let ensureConfigReady: (params: {
    runtime: RuntimeEnv;
    commandPath?: string[];
    suppressDoctorStdout?: boolean;
  }) => Promise<void>;
  let resetConfigGuardStateForTests: () => void;

  async function runEnsureConfigReady(commandPath: string[], suppressDoctorStdout = false) {
    const runtime = makeRuntime();
    await ensureConfigReady({ runtime: runtime as never, commandPath, suppressDoctorStdout });
    return runtime;
  }

  function setInvalidSnapshot(overrides?: Partial<ReturnType<typeof makeSnapshot>>) {
    const snapshot = {
      ...makeSnapshot(),
      exists: true,
      valid: false,
      issues: [{ path: "channels.whatsapp", message: "invalid" }],
      ...overrides,
    };
    readConfigFileSnapshotMock.mockResolvedValue(snapshot);
    loadAndMaybeMigrateDoctorConfigMock.mockResolvedValue({
      snapshot,
      baseConfig: {},
    });
  }

  beforeAll(async () => {
    ({
      ensureConfigReady,
      __test__: { resetConfigGuardStateForTests },
    } = await import("./config-guard.js"));
  });

  afterAll(() => {
    for (const id of mockedModuleIds) {
      vi.doUnmock(id);
    }
    vi.resetModules();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetConfigGuardStateForTests();
    readConfigFileSnapshotMock.mockResolvedValue(makeSnapshot());
    pendingContainerLoadPathRepairMock.mockReturnValue(null);
    loadAndMaybeMigrateDoctorConfigMock.mockImplementation(async () => ({
      snapshot: makeSnapshot(),
      baseConfig: {},
    }));
  });

  it.each([
    {
      name: "skips doctor flow for read-only fast path commands",
      commandPath: ["status"],
      expectedDoctorCalls: 0,
    },
    {
      name: "skips doctor flow for update status",
      commandPath: ["update", "status"],
      expectedDoctorCalls: 0,
    },
    {
      name: "runs doctor flow for commands that may mutate state",
      commandPath: ["message"],
      expectedDoctorCalls: 1,
    },
    {
      name: "runs the lightweight preflight before the gateway runtime starts",
      commandPath: ["gateway"],
      expectedDoctorCalls: 1,
    },
  ])("$name", async ({ commandPath, expectedDoctorCalls }) => {
    await runEnsureConfigReady(commandPath);
    expect(loadAndMaybeMigrateDoctorConfigMock).toHaveBeenCalledTimes(expectedDoctorCalls);
    if (expectedDoctorCalls > 0) {
      expect(loadAndMaybeMigrateDoctorConfigMock).toHaveBeenCalledWith({
        migrateState: false,
        invalidConfigNote: false,
      });
    }
  });

  it("exits for invalid config on non-allowlisted commands", async () => {
    setInvalidSnapshot();
    const runtime = await runEnsureConfigReady(["message"]);

    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("Config invalid"));
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("scripts/strip-unknown-config-keys.ts"));
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  it("does not exit for invalid config on allowlisted commands", async () => {
    setInvalidSnapshot();
    const statusRuntime = await runEnsureConfigReady(["status"]);
    expect(statusRuntime.exit).not.toHaveBeenCalled();

    const gatewayRuntime = await runEnsureConfigReady(["gateway", "health"]);
    expect(gatewayRuntime.exit).not.toHaveBeenCalled();

    const bareGatewayRuntime = await runEnsureConfigReady(["gateway"]);
    expect(bareGatewayRuntime.exit).not.toHaveBeenCalled();

    // The shipped container argv is `runtime --bind lan --port 18789`, which
    // getCommandPathWithRootOptions reads as ["gateway", "lan"]. Keying the
    // exception on the subcommand crash-looped tenant-1a2b3c4e on 0.3.177.
    const containerGatewayRuntime = await runEnsureConfigReady(["gateway", "lan"]);
    expect(containerGatewayRuntime.exit).not.toHaveBeenCalled();
  });

  it("names the paths the gateway is about to remove instead of calling the config invalid", async () => {
    // Three tenants arriving from the 0.3.176 layout printed the red banner on
    // the very boot whose reconcile removed these paths (2026-09-17). The guard
    // asks the bootstrap what it will repair; it writes nothing itself.
    const stale = ["/app/team-orchestration", "/app/email", "/app/player-one-models"];
    const parsed = { plugins: { load: { paths: stale } } };
    const issues = stale.map((entry) => ({
      path: "plugins.load.paths",
      message: `plugin: plugin path not found: ${entry}`,
    }));
    setInvalidSnapshot({ issues, parsed } as never);
    pendingContainerLoadPathRepairMock.mockReturnValue(stale);

    const runtime = await runEnsureConfigReady(["gateway", "lan"]);

    expect(pendingContainerLoadPathRepairMock).toHaveBeenCalledWith({ parsed, issues });
    expect(runtime.error).toHaveBeenCalledTimes(1);
    expect(runtime.error).not.toHaveBeenCalledWith(expect.stringContaining("Config invalid"));
    for (const entry of stale) {
      expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(entry));
    }
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it("keeps the full banner when the gateway's repair is not the whole story, and for every other command", async () => {
    // The bootstrap answers null for any issue it does not repair: the banner stands.
    setInvalidSnapshot();
    pendingContainerLoadPathRepairMock.mockReturnValue(null);
    const gatewayRuntime = await runEnsureConfigReady(["gateway", "lan"]);
    expect(gatewayRuntime.error).toHaveBeenCalledWith(expect.stringContaining("Config invalid"));

    // Another command never asks, even when the repair would cover it: it does
    // not run the repair, so for it the config IS invalid, and it still exits.
    resetConfigGuardStateForTests();
    pendingContainerLoadPathRepairMock.mockClear();
    pendingContainerLoadPathRepairMock.mockReturnValue(["/app/email"]);
    const messageRuntime = await runEnsureConfigReady(["message"]);
    expect(pendingContainerLoadPathRepairMock).not.toHaveBeenCalled();
    expect(messageRuntime.error).toHaveBeenCalledWith(expect.stringContaining("Config invalid"));
    expect(messageRuntime.exit).toHaveBeenCalledWith(1);
  });

  it("keeps the full banner when legacy keys are present beside a repairable path", async () => {
    setInvalidSnapshot({
      issues: [{ path: "plugins.load.paths", message: "plugin: plugin path not found: /app/email" }],
      legacyIssues: [{ path: "gateway.token", message: "legacy key" }],
    } as never);
    pendingContainerLoadPathRepairMock.mockReturnValue(["/app/email"]);
    const runtime = await runEnsureConfigReady(["gateway"]);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("Config invalid"));
  });

  it("reports an auto-migrated legacy key as being migrated instead of invalid on gateway boot", async () => {
    const parsed = {
      agents: {
        defaults: {
          contextPruning: { mode: "cache-ttl", ttl: "1h" },
          compaction: { mode: "safeguard" },
        },
      },
    };
    const issue = {
      path: "agents.defaults.contextPruning",
      message: "agents.defaults.contextPruning was removed and is stripped automatically on load.",
    };
    setInvalidSnapshot({
      parsed,
      resolved: parsed,
      issues: [issue],
      legacyIssues: [issue],
    } as never);

    const runtime = await runEnsureConfigReady(["gateway", "lan"]);

    expect(runtime.error).toHaveBeenCalledTimes(1);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("agents.defaults.contextPruning"));
    expect(runtime.error).toHaveBeenCalledWith(expect.stringMatching(/migrat/i));
    expect(runtime.error).not.toHaveBeenCalledWith(expect.stringContaining("Config invalid"));
    expect(runtime.error).not.toHaveBeenCalledWith(expect.stringContaining("scripts/strip-unknown-config-keys.ts"));
    expect(runtime.exit).not.toHaveBeenCalled();

    // Non-gateway commands do not run the boot migration: they still report Config invalid and exit.
    resetConfigGuardStateForTests();
    const messageRuntime = await runEnsureConfigReady(["message"]);
    expect(messageRuntime.error).toHaveBeenCalledWith(expect.stringContaining("Config invalid"));
    expect(messageRuntime.exit).toHaveBeenCalledWith(1);
  });

  it("keeps the full banner for an auto-migrated legacy key in Nix mode or beside another error", async () => {
    const issue = {
      path: "agents.defaults.contextPruning",
      message: "agents.defaults.contextPruning was removed and is stripped automatically on load.",
    };
    const cleanLegacy = {
      agents: { defaults: { contextPruning: { mode: "cache-ttl" } } },
    };

    const previousNix = process.env.PLAYER_ONE_NIX_MODE;
    process.env.PLAYER_ONE_NIX_MODE = "1";
    try {
      setInvalidSnapshot({
        parsed: cleanLegacy,
        resolved: cleanLegacy,
        issues: [issue],
        legacyIssues: [issue],
      } as never);
      const nixRuntime = await runEnsureConfigReady(["gateway"]);
      expect(nixRuntime.error).toHaveBeenCalledWith(expect.stringContaining("Config invalid"));
    } finally {
      if (previousNix === undefined) {
        delete process.env.PLAYER_ONE_NIX_MODE;
      } else {
        process.env.PLAYER_ONE_NIX_MODE = previousNix;
      }
    }

    resetConfigGuardStateForTests();
    const mixed = {
      agents: { defaults: { contextPruning: { mode: "cache-ttl" } } },
      unknownUnmigratedKey: true,
    };
    setInvalidSnapshot({
      parsed: mixed,
      resolved: mixed,
      issues: [issue, { path: "", message: 'Unrecognized key: "unknownUnmigratedKey"' }],
      legacyIssues: [issue],
    } as never);
    const mixedRuntime = await runEnsureConfigReady(["gateway"]);
    expect(mixedRuntime.error).toHaveBeenCalledWith(expect.stringContaining("Config invalid"));

    resetConfigGuardStateForTests();
    const unmigratable = { heartbeat: "30m" };
    const heartbeatIssue = { path: "heartbeat", message: "top-level heartbeat is not a valid config path" };
    setInvalidSnapshot({
      parsed: unmigratable,
      resolved: unmigratable,
      issues: [heartbeatIssue],
      legacyIssues: [heartbeatIssue],
    } as never);
    const heartbeatRuntime = await runEnsureConfigReady(["gateway"]);
    expect(heartbeatRuntime.error).toHaveBeenCalledWith(expect.stringContaining("Config invalid"));

    resetConfigGuardStateForTests();
    setInvalidSnapshot({
      parsed: { $include: "./legacy.json" },
      resolved: cleanLegacy,
      issues: [issue],
      legacyIssues: [issue],
    } as never);
    const includedRuntime = await runEnsureConfigReady(["gateway"]);
    expect(includedRuntime.error).toHaveBeenCalledWith(expect.stringContaining("Config invalid"));
  });

  it("runs doctor migration flow only once per module instance", async () => {
    const runtimeA = makeRuntime();
    const runtimeB = makeRuntime();

    await ensureConfigReady({ runtime: runtimeA as never, commandPath: ["message"] });
    await ensureConfigReady({ runtime: runtimeB as never, commandPath: ["message"] });
    expect(loadAndMaybeMigrateDoctorConfigMock).toHaveBeenCalledTimes(1);
  });

  it("still runs doctor flow when stdout suppression is enabled", async () => {
    await runEnsureConfigReady(["message"], true);
    expect(loadAndMaybeMigrateDoctorConfigMock).toHaveBeenCalledTimes(1);
  });

  it("prevents preflight stdout noise when suppression is enabled", async () => {
    loadAndMaybeMigrateDoctorConfigMock.mockImplementation(async () => {
      process.stdout.write("Doctor warnings\n");
      return {
        snapshot: makeSnapshot(),
        baseConfig: {},
      };
    });
    const output = await withCapturedStdout(async () => {
      await runEnsureConfigReady(["message"], true);
    });
    expect(output).not.toContain("Doctor warnings");
  });

  it("allows preflight stdout noise when suppression is not enabled", async () => {
    loadAndMaybeMigrateDoctorConfigMock.mockImplementation(async () => {
      process.stdout.write("Doctor warnings\n");
      return {
        snapshot: makeSnapshot(),
        baseConfig: {},
      };
    });
    const output = await withCapturedStdout(async () => {
      await runEnsureConfigReady(["message"], false);
    });
    expect(output).toContain("Doctor warnings");
  });
});
