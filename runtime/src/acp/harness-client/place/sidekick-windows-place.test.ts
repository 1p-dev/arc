import { afterEach, describe, expect, it } from "vitest";
import type { HarnessComputerFacts } from "../../../agents/harness-permissions/index.js";
import { ANTIGRAVITY_HARNESS, CLAUDE_HARNESS, type HarnessDefinition } from "../../../canon/harnesses/index.js";
import { NodeProcessStreamError } from "../../../infra/node-process-stream-call.js";
import { SIDEKICK_STREAM_SPAWN_FAILED } from "../../../infra/sidekick-process-stream.js";
import { arcMcpBridgeServer } from "../arc-mcp-bridge-script.js";
import type { AcpLaunch, AcpTransport } from "../transport.js";
import { sidekickPlace } from "./sidekick-place.js";
import { SidekickPosixPlace } from "./sidekick-posix-place.js";
import {
  parseWindowsWhereExe,
  resetWindowsCliForTests,
  SidekickWindowsPlace,
  WINDOWS_CLI_PATHS_SCRIPT,
  WINDOWS_ENSURE_AGENT_HOME_SCRIPT,
  WINDOWS_WHERE_EXE,
  WINDOWS_WRITE_PRIVATE_FILE_SCRIPT,
} from "./sidekick-windows-place.js";
import {
  isWindowsDrivePath,
  isWindowsSafeExe,
  validateWindowsComputerPath,
  WINDOWS_PATHS,
  windowsPrivateRelativeSegments,
} from "./windows.js";

type ScriptedAnswer = { answer: string; code?: number; stderr?: string };

function scriptedComputer(answers: ScriptedAnswer[]) {
  const launches: AcpLaunch[] = [];
  const inputs: Buffer[] = [];
  const transport: AcpTransport = {
    open: async (launch) => {
      launches.push(launch);
      const next = answers.shift() ?? { answer: "", code: 1 };
      const chunks: Uint8Array[] = [];
      return {
        stdin: new WritableStream<Uint8Array>({
          write(chunk) {
            chunks.push(chunk);
          },
          close() {
            inputs.push(Buffer.concat(chunks));
          },
        }),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(next.answer));
            controller.close();
          },
        }),
        stop: async () => {},
        exited: Promise.resolve(next.code ?? 0),
        ...(next.stderr ? { stderrTail: () => next.stderr ?? "" } : {}),
      };
    },
  };
  return { transport, launches, inputs };
}

function windowsPlace(
  answers: ScriptedAnswer[],
  facts: () => HarnessComputerFacts = () => ({
    connected: true,
    platform: "win32",
    displayName: "WORKSTATION1",
    sidekickVersion: "1.2.0",
    relay: false,
    connection: "conn-1",
  }),
) {
  const computer = scriptedComputer(answers);
  const place = new SidekickWindowsPlace(
    { name: "workstation1", nodeId: "node-win-1" },
    { transport: () => computer.transport, facts },
  );
  return { place, launches: computer.launches, inputs: computer.inputs };
}

afterEach(() => {
  resetWindowsCliForTests();
});

describe("Windows path and validation helpers", () => {
  it("uses Win32 paths and accepts only local drive-letter absolute paths", () => {
    expect(WINDOWS_PATHS.sep).toBe("\\");
    expect(WINDOWS_PATHS.join("C:\\Users\\sam\\.player-one\\agents\\robin", "..", "..")).toBe(
      "C:\\Users\\sam\\.player-one",
    );
    expect(WINDOWS_PATHS.endpointHome("codex", "C:\\Users\\sam\\.player-one\\harnesses")).toBe(
      "C:\\Users\\sam\\.player-one\\harnesses\\codex\\arc-endpoint",
    );
    expect(() => WINDOWS_PATHS.endpointHome("codex")).toThrow(/not given/u);

    expect(isWindowsDrivePath("C:\\Users\\sam")).toBe(true);
    expect(isWindowsDrivePath("d:\\tools\\node.exe")).toBe(true);
    for (const bad of [
      "/home/sam",
      "\\Windows\\System32",
      "\\\\evil-server\\share\\agy.exe",
      "C:relative\\path",
      "C:\\Users\\sam\nC:\\other",
      "C:\\Users\\sam\u0000",
    ]) {
      expect(isWindowsDrivePath(bad), bad).toBe(false);
    }
  });

  it("accepts only .exe commands and refuses cmd.exe, .cmd, .bat and .ps1 shims", () => {
    expect(isWindowsSafeExe("agy.exe")).toBe(true);
    expect(isWindowsSafeExe("C:\\nvm4w\\nodejs\\node.exe")).toBe(true);
    for (const bad of [
      "cmd.exe",
      "C:\\Windows\\System32\\cmd.exe",
      "agy.cmd",
      "agy.bat",
      "agy.ps1",
      "agy",
      "agy.exe\n",
      " agy.exe",
    ]) {
      expect(isWindowsSafeExe(bad), bad).toBe(false);
    }
  });

  it("allows only %LOCALAPPDATA%, %APPDATA% and %USERPROFILE% .exe paths in computerPaths.windows", () => {
    expect(validateWindowsComputerPath("%LOCALAPPDATA%\\agy\\bin\\agy.exe")).toBe("%LOCALAPPDATA%\\agy\\bin\\agy.exe");
    expect(validateWindowsComputerPath("%APPDATA%\\tool\\cli.exe")).toBe("%APPDATA%\\tool\\cli.exe");
    expect(validateWindowsComputerPath("%USERPROFILE%\\.local\\bin\\agy.exe")).toBe(
      "%USERPROFILE%\\.local\\bin\\agy.exe",
    );
    for (const bad of [
      "%PATH%\\agy.exe",
      "%TEMP%\\agy.exe",
      "%SystemRoot%\\System32\\agy.exe",
      "C:\\agy\\agy.exe",
      "%LOCALAPPDATA%\\agy\\..\\evil.exe",
      "%LOCALAPPDATA%\\agy/agy.exe",
      "%LOCALAPPDATA%\\agy\\agy.cmd",
      "%LOCALAPPDATA%\\agy\\CON.exe",
      "%LOCALAPPDATA%\\agy\\%USERNAME%\\agy.exe",
    ]) {
      expect(() => validateWindowsComputerPath(bad), bad).toThrow(/Invalid Windows computer path/u);
    }
  });

  it("confines writePrivateFile paths strictly under %USERPROFILE%\\.player-one", () => {
    expect(windowsPrivateRelativeSegments("harnesses\\codex\\arc-endpoint\\config.toml")).toEqual([
      "harnesses",
      "codex",
      "arc-endpoint",
      "config.toml",
    ]);
    expect(
      windowsPrivateRelativeSegments("C:\\Users\\sam\\.player-one\\harnesses\\codex\\config.toml", "C:\\Users\\sam"),
    ).toEqual(["harnesses", "codex", "config.toml"]);

    for (const bad of [
      "",
      "..\\outside.txt",
      "harnesses\\..\\outside.txt",
      "C:\\Windows\\System32\\evil.txt",
      "C:\\Users\\other\\.player-one\\x.txt",
      "/etc/passwd",
      "\\\\server\\share\\file.txt",
      "harnesses\\CON",
      "harnesses\\nul.txt",
      "harnesses\\file.txt:ads",
      "harnesses\\trailing.",
      "harnesses\\trailing ",
      "harnesses\\a\nb",
    ]) {
      expect(() => windowsPrivateRelativeSegments(bad, "C:\\Users\\sam"), bad).toThrow();
    }
  });

  it("parses where.exe output for .exe only and flags .cmd/.bat shims", () => {
    expect(parseWindowsWhereExe("C:\\tools\\agy.cmd\nC:\\tools\\agy.bat\nC:\\bin\\agy.exe\n", "agy.exe")).toEqual({
      found: "C:\\bin\\agy.exe",
      sawShim: true,
    });
    expect(parseWindowsWhereExe("C:\\tools\\agy.cmd\nC:\\tools\\agy.bat\n", "agy.exe")).toEqual({
      sawShim: true,
    });
    expect(parseWindowsWhereExe("\\\\evil\\share\\agy.exe\n/usr/bin/agy.exe\nC:\\bin\\other.exe\n", "agy.exe")).toEqual(
      { sawShim: false },
    );
  });
});

describe("SidekickWindowsPlace", () => {
  it("resolves node.exe via where.exe without cwd before home is known, caches per connection, and feeds the bridge", async () => {
    let connection = "conn-1";
    const { place, launches } = windowsPlace(
      [
        { answer: "C:\\tools\\node.cmd\r\nC:\\nvm4w\\nodejs\\node.exe\r\nC:\\Program Files\\nodejs\\node.exe\r\n" },
        { answer: "C:\\Program Files\\nodejs\\node.exe\r\n" },
      ],
      () => ({ connected: true, platform: "win32", relay: true, connection }),
    );
    const node = await place.findNode();
    expect(node).toBe("C:\\nvm4w\\nodejs\\node.exe");
    expect(await place.findNode()).toBe("C:\\nvm4w\\nodejs\\node.exe");
    expect(launches).toEqual([{ command: WINDOWS_WHERE_EXE, args: ["node.exe"], env: {} }]);
    expect(launches[0]).not.toHaveProperty("cwd");

    // The MCP bridge uses the resolved Windows node.exe path.
    const bridge = arcMcpBridgeServer({
      relayPath: "\\\\.\\pipe\\sidekick-relay-0123456789abcdef0123456789abcdef",
      onComputer: true,
      node,
    });
    expect(bridge.command).toBe("C:\\nvm4w\\nodejs\\node.exe");

    // Reconnect re-queries node.exe.
    connection = "conn-2";
    expect(await place.findNode()).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(launches).toHaveLength(2);
  });

  it("omits cwd until home is learnt, then sends facts.home, and normalizes CRLF", async () => {
    const { place, launches } = windowsPlace([
      { answer: "C:\\nvm4w\\nodejs\\node.exe\r\n" },
      { answer: "C:\\Users\\sam\r\n" },
      { answer: "line1\r\nline2\r\n" },
    ]);
    expect(place.facts.home).toBeUndefined();
    expect(await place.home()).toBe("C:\\Users\\sam");
    expect(place.facts.home).toBe("C:\\Users\\sam");
    // Both initial where.exe and initial home script omitted cwd (Sidekick refuses / on Windows).
    expect(launches[0]).not.toHaveProperty("cwd");
    expect(launches[1]).not.toHaveProperty("cwd");
    expect(launches[1]?.command).toBe("C:\\nvm4w\\nodejs\\node.exe");
    // The real path, as the scripts that make folders there answer.
    expect(launches[1]?.args.join(" ")).toContain("realpathSync");

    const ran = await place.run({ script: "1", args: [] }, { maxAnswerBytes: 64 });
    expect(ran).toEqual({ code: 0, answer: "line1\nline2\n" });
    expect(launches[2]?.cwd).toBe("C:\\Users\\sam");
  });

  it("reports Windows facts including pipe relay and sidekickVersion", () => {
    let relay = false;
    const { place } = windowsPlace([], () => ({
      connected: true,
      platform: "win32",
      relay,
      sidekickVersion: "1.2.0",
    }));
    expect(place.facts).toEqual({
      os: "windows",
      wsl: false,
      shell: "none",
      connected: true,
      sidekickVersion: "1.2.0",
      relay: "none",
    });
    relay = true;
    expect(place.facts.relay).toBe("pipe");
  });

  it("resolves adapterCommand from acp.windows and refuses missing or shim commands", () => {
    const { place } = windowsPlace([]);
    expect(place.adapterCommand(ANTIGRAVITY_HARNESS)).toEqual({
      command: "agy.exe",
      args: ["acp"],
    });
    expect(() => place.adapterCommand(CLAUDE_HARNESS)).toThrow(/no Windows ACP launch/u);
    const badDef: HarnessDefinition = {
      ...ANTIGRAVITY_HARNESS,
      acp: { ...ANTIGRAVITY_HARNESS.acp, windows: { command: "agy.cmd", args: ["acp"] } },
    };
    expect(() => place.adapterCommand(badDef)).toThrow(/must be a \.exe/u);
  });

  it("finds CLI from computerPaths.windows first, falls back to where.exe, refuses shims, and forgets on spawn failure", async () => {
    // 1. Found in computerPaths.windows
    const hit = windowsPlace([
      { answer: "C:\\nvm4w\\nodejs\\node.exe\r\n" },
      { answer: "C:\\Users\\sam\\AppData\\Local\\agy\\bin\\agy.exe\r\n" },
    ]);
    expect(await hit.place.findCli(ANTIGRAVITY_HARNESS)).toBe("C:\\Users\\sam\\AppData\\Local\\agy\\bin\\agy.exe");
    expect(hit.launches[1]).toMatchObject({
      command: "C:\\nvm4w\\nodejs\\node.exe",
      args: ["-e", WINDOWS_CLI_PATHS_SCRIPT, "%LOCALAPPDATA%\\agy\\bin\\agy.exe"],
    });
    // Cached on second call
    expect(await hit.place.findCli(ANTIGRAVITY_HARNESS)).toBe("C:\\Users\\sam\\AppData\\Local\\agy\\bin\\agy.exe");
    expect(hit.launches).toHaveLength(2);

    // Forgets on spawn failure
    expect(
      hit.place.forgetCli(ANTIGRAVITY_HARNESS, new NodeProcessStreamError(SIDEKICK_STREAM_SPAWN_FAILED, "not found")),
    ).toBe(true);

    // 2. Misses computerPaths.windows (exit 3), falls back to where.exe, skips .cmd and picks .exe
    const fallback = windowsPlace([
      { answer: "C:\\nvm4w\\nodejs\\node.exe\r\n" },
      { answer: "", code: 3 },
      { answer: "C:\\Users\\sam\\AppData\\Roaming\\npm\\agy.cmd\r\nC:\\tools\\agy.exe\r\n" },
    ]);
    expect(await fallback.place.findCli(ANTIGRAVITY_HARNESS)).toBe("C:\\tools\\agy.exe");
    expect(fallback.launches[2]).toMatchObject({ command: WINDOWS_WHERE_EXE, args: ["agy"] });

    resetWindowsCliForTests();

    // 3. Only .cmd/.bat shims on PATH -> explicitly refused
    const shimOnly = windowsPlace([
      { answer: "C:\\nvm4w\\nodejs\\node.exe\r\n" },
      { answer: "", code: 3 },
      { answer: "C:\\Users\\sam\\AppData\\Roaming\\npm\\agy.cmd\r\n" },
    ]);
    await expect(shimOnly.place.findCli(ANTIGRAVITY_HARNESS)).rejects.toThrow(/\.cmd\/\.bat\/\.ps1 shim/u);
  });

  it("ensures Windows agent homes via the icacls-tightened helper script", async () => {
    const { place, launches } = windowsPlace([
      { answer: "C:\\nvm4w\\nodejs\\node.exe\r\n" },
      { answer: "C:\\Users\\sam\\AppData\\Local\\.player-one\\agents\\robin\r\n" },
    ]);
    const dir = await place.ensureAgentHome("robin");
    expect(dir).toBe("C:\\Users\\sam\\AppData\\Local\\.player-one\\agents\\robin");
    expect(launches[1]).toMatchObject({
      command: "C:\\nvm4w\\nodejs\\node.exe",
      args: ["-e", WINDOWS_ENSURE_AGENT_HOME_SCRIPT, "robin"],
    });
  });

  it("writes private files via stdin only under %USERPROFILE%\\.player-one using icacls script", async () => {
    const { place, launches, inputs } = windowsPlace([
      { answer: "C:\\nvm4w\\nodejs\\node.exe\r\n" },
      { answer: "C:\\Users\\sam\\.player-one\\harnesses\\codex\\arc-endpoint\\config.toml\r\n" },
    ]);
    const written = await place.writePrivateFile(
      "harnesses\\codex\\arc-endpoint\\config.toml",
      Buffer.from("secret-content"),
    );
    expect(written).toBe("C:\\Users\\sam\\.player-one\\harnesses\\codex\\arc-endpoint\\config.toml");
    expect(launches[1]).toMatchObject({
      command: "C:\\nvm4w\\nodejs\\node.exe",
      args: ["-e", WINDOWS_WRITE_PRIVATE_FILE_SCRIPT, "harnesses", "codex", "arc-endpoint", "config.toml"],
    });
    expect(JSON.stringify(launches[1]?.args)).not.toContain("secret-content");
    expect(inputs[1]?.toString("utf8")).toBe("secret-content");

    // Hostile path refused before starting anything
    await expect(place.writePrivateFile("..\\escape.txt", Buffer.from("x"))).rejects.toThrow();
    expect(launches).toHaveLength(2);
  });

  it("stages and removes a per-session Codex folder under %USERPROFILE%\\.player-one\\harnesses\\codex\\arc-endpoint", async () => {
    const { place, launches, inputs } = windowsPlace([
      { answer: "C:\\nvm4w\\nodejs\\node.exe\r\n" },
      { answer: "C:\\Users\\sam\\.player-one\\harnesses\\codex\\arc-endpoint\\session-abc123\\config.toml\r\n" },
      { answer: '["codex"]\r\n' },
    ]);
    const dir = await place.writeHarnessFolder({
      harness: "codex",
      folder: "arc-endpoint/session-abc123",
      files: { "config.toml": 'developer_instructions = "large"\n' },
    });
    expect(dir).toBe("C:\\Users\\sam\\.player-one\\harnesses\\codex\\arc-endpoint\\session-abc123");
    expect(inputs[1]?.toString("utf8")).toBe('developer_instructions = "large"\n');
    expect(await place.removeHarnessEndpointFolder({ harness: "codex", folder: "session-abc123" })).toBe(true);
    expect(launches[2]?.args.slice(-2)).toEqual(["codex", "session-abc123"]);
  });

  it("selects SidekickWindowsPlace on win32 and SidekickPosixPlace on POSIX via sidekickPlace", () => {
    const transport = () => scriptedComputer([]).transport;
    expect(
      sidekickPlace(
        { name: "win", nodeId: "n1" },
        { transport, facts: () => ({ connected: true, platform: "win32" }) },
      ),
    ).toBeInstanceOf(SidekickWindowsPlace);
    expect(
      sidekickPlace(
        { name: "lin", nodeId: "n2" },
        { transport, facts: () => ({ connected: true, platform: "linux" }) },
      ),
    ).toBeInstanceOf(SidekickPosixPlace);
  });
});
