/**
 * `1p acp` speaks the Agent Client Protocol on stdout, one JSON-RPC frame per
 * line, so anything else the CLI prints there is a corrupt frame (#780): the
 * built-in client logs each such line as a parse error and skips it, and a
 * stricter client could drop the connection. The startup config preflight
 * prints its panels ("Config warnings", "Channel accounts") with `note()`,
 * which writes to stdout, and the banner goes there too in a terminal.
 *
 * These cases run the real preAction hook, the real config guard, the real
 * preflight and the real `note()` against the real `acp` registration; only
 * the config snapshot, the session-store scan and the banner are stand-ins,
 * so a warning is guaranteed and the banner is visible without a TTY.
 */
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const snapshot = vi.hoisted(() => ({
  exists: true,
  valid: true,
  path: "/tmp/player-one-acp-stdout-test/1p.json",
  issues: [],
  legacyIssues: [],
  warnings: [{ path: "plugins.entries.demo", message: "plugin disabled (disabled) but config is present" }],
  config: {},
  parsed: {},
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  readConfigFileSnapshot: vi.fn(async () => snapshot),
}));

vi.mock("../../config/sessions/orphaned-account-scan.js", () => ({
  scanOrphanedAccountSessions: vi.fn(async () => ({ orphaned: [], sessionStoreFound: false })),
}));

// The real banner prints only when stdout is a TTY, which it never is under
// vitest. This one prints unconditionally, as the real one does in a terminal.
vi.mock("../banner.js", () => ({
  emitCliBanner: () => {
    process.stdout.write("Player One 9.9.9-test (banner)\n");
  },
}));

import { loggingState } from "../../logging/state.js";
import { registerAcpCli } from "../acp-cli.js";
import { __test__ as configGuardTest } from "./config-guard.js";
import { registerPreActionHooks } from "./preaction.js";

const FRAME = JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocolVersion: 1 } });

let savedArgv: string[];
let savedTitle: string;
let savedForceStderr: boolean;
let savedNoWarnings: string | undefined;

beforeEach(() => {
  savedArgv = [...process.argv];
  savedTitle = process.title;
  savedForceStderr = loggingState.forceConsoleToStderr;
  savedNoWarnings = process.env.NODE_NO_WARNINGS;
  loggingState.forceConsoleToStderr = false;
  configGuardTest.resetConfigGuardStateForTests();
});

afterEach(() => {
  process.argv = savedArgv;
  process.title = savedTitle;
  loggingState.forceConsoleToStderr = savedForceStderr;
  if (savedNoWarnings === undefined) {
    delete process.env.NODE_NO_WARNINGS;
  } else {
    process.env.NODE_NO_WARNINGS = savedNoWarnings;
  }
});

/** Parse `argv` through a program with the preAction hooks, capturing both streams. */
async function runCli(argv: string[], build: (program: Command) => void) {
  const program = new Command().name("1p");
  program.exitOverride();
  build(program);
  registerPreActionHooks(program, "9.9.9-test");
  const stdout: string[] = [];
  const stderr: string[] = [];
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  process.argv = ["node", "1p", ...argv];
  try {
    await program.parseAsync(argv, { from: "user" });
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
  return { stdout: stdout.join(""), stderr: stderr.join("") };
}

/** The real `acp` registration, with the bridge swapped for one frame on stdout. */
function withAcpBridge(program: Command) {
  registerAcpCli(program);
  const acp = program.commands.find((command) => command.name() === "acp");
  if (!acp) {
    throw new Error("acp command not registered");
  }
  acp.action(() => {
    process.stdout.write(`${FRAME}\n`);
  });
  const client = acp.commands.find((command) => command.name() === "client");
  client?.action(() => {});
}

describe("1p acp keeps stdout for protocol frames", () => {
  it("carries only protocol frames on stdout when a config warning exists", async () => {
    const { stdout, stderr } = await runCli(["acp"], withAcpBridge);

    const lines = stdout.split("\n").filter((line) => line.trim().length > 0);
    expect(lines).toEqual([FRAME]);
    // Routed, not lost: the operator still sees both panels.
    expect(stderr).toContain("Config warnings");
    expect(stderr).toContain("plugins.entries.demo");
    expect(stderr).toContain("Channel accounts");
    // Anything the bridge logs later goes to stderr too.
    expect(loggingState.forceConsoleToStderr).toBe(true);
  });

  it("still keeps stdout clean when a gateway option value follows the command", async () => {
    // The CLI's command path reads option values as positionals
    // (`acp --url ws://...` is ["acp", "ws://..."]), so the protocol command
    // must be recognised by the command commander chose, not the path.
    const { stdout } = await runCli(["acp", "--url", "ws://127.0.0.1:18789"], withAcpBridge);

    expect(stdout.split("\n").filter((line) => line.trim().length > 0)).toEqual([FRAME]);
  });
});

describe("other commands print exactly what they did before", () => {
  it.each([
    { name: "an ordinary command", argv: ["cron", "list"] },
    { name: "the interactive ACP client, whose stdout is the person's terminal", argv: ["acp", "client"] },
  ])("$name keeps the banner and the panels on stdout", async ({ argv }) => {
    const { stdout } = await runCli(argv, (program) => {
      withAcpBridge(program);
      program
        .command("cron")
        .command("list")
        .action(() => {});
    });

    expect(stdout).toContain("Player One 9.9.9-test (banner)");
    expect(stdout).toContain("Config warnings");
    expect(stdout).toContain("Channel accounts");
    expect(loggingState.forceConsoleToStderr).toBe(false);
  });
});
