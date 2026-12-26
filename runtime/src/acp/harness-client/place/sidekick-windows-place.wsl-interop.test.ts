import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ANTIGRAVITY_HARNESS, type HarnessDefinition } from "../../../canon/harnesses/index.js";
import type { AcpChannel, AcpLaunch, AcpTransport } from "../transport.js";
import { resetWindowsCliForTests, SidekickWindowsPlace } from "./sidekick-windows-place.js";

/**
 * PC-only WSL-to-Windows interop test for `SidekickWindowsPlace`: runs its real helpers (`where.exe`, `node.exe -e`,
 * `whoami.exe`, `icacls.exe`) on real Windows through WSL interop, strictly inside a fresh scratch `%TEMP%` home and
 * scratch folder. Never touches the operator's real `%USERPROFILE%`, `agy-pc`'s config, or `agy -p`.
 *
 * Skipped automatically on Linux build runners and non-WSL hosts where Windows interop binaries are absent.
 */

const WIN_WHERE = "/mnt/c/Windows/System32/where.exe";
const WIN_ICACLS = "/mnt/c/Windows/System32/icacls.exe";
const WIN_WHOAMI = "/mnt/c/Windows/System32/whoami.exe";
const WIN_CMD = "/mnt/c/Windows/System32/cmd.exe";

function hasWslWindowsInterop(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  const interop =
    fs.existsSync("/proc/sys/fs/binfmt_misc/WSLInterop") || fs.existsSync("/proc/sys/fs/binfmt_misc/WSLInterop-late");
  return interop && fs.existsSync(WIN_WHERE) && fs.existsSync(WIN_ICACLS) && fs.existsSync(WIN_WHOAMI);
}

function wslPathToWindows(wslPath: string): string {
  return execFileSync("wslpath", ["-w", wslPath], { encoding: "utf8" }).trim();
}

function windowsPathToWsl(winPath: string): string {
  return execFileSync("wslpath", ["-u", winPath], { encoding: "utf8" }).trim();
}

function resolveWindowsBinaryForWsl(command: string): string {
  if (/^[A-Za-z]:\\/u.test(command)) {
    return windowsPathToWsl(command);
  }
  const lower = command.toLowerCase();
  if (lower === "where.exe") {
    return WIN_WHERE;
  }
  if (lower === "icacls.exe") {
    return WIN_ICACLS;
  }
  if (lower === "whoami.exe") {
    return WIN_WHOAMI;
  }
  return command;
}

/**
 * A stand-in Sidekick transport that runs each launch on real Windows via WSL interop, with USERPROFILE,
 * LOCALAPPDATA, APPDATA and optional extra PATH entries pointing into our isolated scratch folder.
 */
function wslWindowsTransport(scratch: {
  homeWsl: string;
  localAppDataWsl: string;
  appDataWsl: string;
  extraBinWsl?: string;
}) {
  const launches: AcpLaunch[] = [];

  const transport: AcpTransport = {
    open: async (launch): Promise<AcpChannel> => {
      launches.push(launch);
      const executable = resolveWindowsBinaryForWsl(launch.command);
      const cwdWsl = launch.cwd ? windowsPathToWsl(launch.cwd) : scratch.homeWsl;
      // Forward a deterministic Windows PATH via WSLENV (`PATH/l`) when `extraBinWsl` is supplied.
      const env: NodeJS.ProcessEnv = {
        PATH: scratch.extraBinWsl
          ? `${scratch.extraBinWsl}:/mnt/c/Windows/System32:/mnt/c/nvm4w/nodejs:/mnt/c/Program Files/nodejs`
          : (process.env.PATH ?? ""),
        WSLENV: scratch.extraBinWsl
          ? "USERPROFILE/p:LOCALAPPDATA/p:APPDATA/p:PATH/l"
          : "USERPROFILE/p:LOCALAPPDATA/p:APPDATA/p",
        USERPROFILE: scratch.homeWsl,
        LOCALAPPDATA: scratch.localAppDataWsl,
        APPDATA: scratch.appDataWsl,
        ...launch.env,
      };
      const child = spawn(executable, launch.args, {
        cwd: cwdWsl,
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.stdin.on("error", () => {});
      const exited = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      return {
        stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        exited,
        stderrTail: () => stderr,
        stop: async () => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill();
          }
          await exited;
        },
      };
    },
  };
  return { transport, launches };
}

describe.runIf(hasWslWindowsInterop())("SidekickWindowsPlace on real Windows via WSL interop (PC-only)", () => {
  let scratchWsl = "";
  let scratchWin = "";
  let localAppDataWsl = "";
  let appDataWsl = "";
  let extraBinWsl = "";

  beforeEach(() => {
    resetWindowsCliForTests();
    const winTemp = execFileSync(WIN_CMD, ["/c", "echo %TEMP%"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const wslTemp = windowsPathToWsl(winTemp);
    scratchWsl = fs.mkdtempSync(path.join(wslTemp, "p1-win-place-interop-"));
    scratchWin = wslPathToWindows(scratchWsl);
    localAppDataWsl = path.join(scratchWsl, "AppData", "Local");
    appDataWsl = path.join(scratchWsl, "AppData", "Roaming");
    extraBinWsl = path.join(scratchWsl, "scratch-bin");
    fs.mkdirSync(localAppDataWsl, { recursive: true });
    fs.mkdirSync(appDataWsl, { recursive: true });
    fs.mkdirSync(extraBinWsl, { recursive: true });
  });

  afterEach(() => {
    resetWindowsCliForTests();
    if (scratchWsl) {
      fs.rmSync(scratchWsl, { recursive: true, force: true });
    }
  });

  it("resolves real node.exe, reads scratch home, makes agent home, writes icacls-private files, and removes agent homes", async () => {
    const { transport, launches } = wslWindowsTransport({
      homeWsl: scratchWsl,
      localAppDataWsl,
      appDataWsl,
    });
    const place = new SidekickWindowsPlace(
      { name: "WORKSTATION1", nodeId: "node-interop-1" },
      {
        transport: () => transport,
        facts: () => ({
          connected: true,
          platform: "win32",
          displayName: "WORKSTATION1",
          relay: true,
          connection: "c1",
        }),
      },
    );

    // 1. Real where.exe finds node.exe (without passing cwd).
    const nodeExe = await place.findNode();
    expect(nodeExe).toMatch(/^[A-Za-z]:\\.+\\node\.exe$/iu);
    expect(launches[0]).not.toHaveProperty("cwd");

    // 2. Real node.exe reads our scratch USERPROFILE as home (never the real user's home).
    const home = await place.home();
    expect(home.toLowerCase()).toBe(scratchWin.toLowerCase());
    expect(place.facts.home).toBe(home);

    // 3. ensureAgentHome creates <LOCALAPPDATA>\.player-one\agents\robin on real Windows NTFS with owner-only ACLs.
    const agentHome = await place.ensureAgentHome("robin");
    expect(agentHome.toLowerCase()).toBe(`${scratchWin}\\AppData\\Local\\.player-one\\agents\\robin`.toLowerCase());
    expect(fs.existsSync(path.join(localAppDataWsl, ".player-one", "agents", "robin"))).toBe(true);

    const whoami = execFileSync(WIN_WHOAMI, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const localRootAclOut = execFileSync(WIN_ICACLS, [`${scratchWin}\\AppData\\Local\\.player-one`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    expect(localRootAclOut).not.toContain("(I)");
    expect(localRootAclOut.toLowerCase()).toContain(`${whoami.toLowerCase()}:(oi)(ci)(f)`);
    expect(localRootAclOut).not.toMatch(/Everyone|BUILTIN\\Users|Authenticated Users/iu);

    const agentHomeAclOut = execFileSync(WIN_ICACLS, [agentHome], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    expect(agentHomeAclOut).not.toContain("(I)");
    expect(agentHomeAclOut.toLowerCase()).toContain(`${whoami.toLowerCase()}:(oi)(ci)(f)`);

    // Prefer the existing LOCALAPPDATA folder even if a home folder also appears beside it.
    fs.mkdirSync(path.join(scratchWsl, ".player-one", "agents", "robin"), { recursive: true });
    const agentHomeAgain = await place.ensureAgentHome("robin");
    expect(agentHomeAgain.toLowerCase()).toBe(
      `${scratchWin}\\AppData\\Local\\.player-one\\agents\\robin`.toLowerCase(),
    );

    // 4. writePrivateFile cuts inheritance and grants ONLY the current Windows user (F).
    const secretFile = await place.writePrivateFile(
      "harnesses\\codex\\arc-endpoint\\secret.txt",
      Buffer.from("private-value-1"),
    );
    expect(secretFile.toLowerCase()).toBe(
      `${scratchWin}\\.player-one\\harnesses\\codex\\arc-endpoint\\secret.txt`.toLowerCase(),
    );
    expect(fs.readFileSync(windowsPathToWsl(secretFile), "utf8")).toBe("private-value-1");

    const aclOut = execFileSync(WIN_ICACLS, [secretFile], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    // Inheritance cut on both the file and the `.player-one` root.
    expect(aclOut).not.toContain("(I)");
    expect(aclOut.toLowerCase()).toContain(`${whoami.toLowerCase()}:(f)`);
    expect(aclOut).not.toMatch(/Everyone|BUILTIN\\Users|Authenticated Users/iu);

    const rootAclOut = execFileSync(WIN_ICACLS, [`${scratchWin}\\.player-one`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    expect(rootAclOut).not.toContain("(I)");
    expect(rootAclOut.toLowerCase()).toContain(`${whoami.toLowerCase()}:(oi)(ci)(f)`);

    // Atomic overwrite preserves user-only ACL.
    await place.writePrivateFile("harnesses\\codex\\arc-endpoint\\secret.txt", Buffer.from("private-value-2"));
    expect(fs.readFileSync(windowsPathToWsl(secretFile), "utf8")).toBe("private-value-2");

    // 5. writeHarnessFolder writes files via writePrivateFile and returns the real Windows folder path.
    const writtenDir = await place.writeHarnessFolder({
      harness: "gemini",
      folder: "arc-endpoint/robin",
      files: { "settings.json": '{"ok":true}\n' },
    });
    expect(writtenDir.toLowerCase()).toBe(
      `${scratchWin}\\.player-one\\harnesses\\gemini\\arc-endpoint\\robin`.toLowerCase(),
    );
    expect(fs.readFileSync(path.join(windowsPathToWsl(writtenDir), "settings.json"), "utf8")).toBe('{"ok":true}\n');

    // 6. removeAgentHomes removes the harness endpoint home while leaving the agent's own work folder intact.
    const removed = await place.removeAgentHomes("robin");
    expect(removed).toContain("gemini");
    expect(fs.existsSync(windowsPathToWsl(writtenDir))).toBe(false);
    expect(fs.existsSync(path.join(localAppDataWsl, ".player-one", "agents", "robin"))).toBe(true);
  }, 30_000);

  it("expands %LOCALAPPDATA% in findCli and refuses .cmd/.bat shims via real where.exe", async () => {
    // Seed a dummy .exe inside scratch %LOCALAPPDATA%\fake-agy\bin\fake-agy.exe.
    const fakeAgyDir = path.join(localAppDataWsl, "fake-agy", "bin");
    fs.mkdirSync(fakeAgyDir, { recursive: true });
    fs.writeFileSync(path.join(fakeAgyDir, "fake-agy.exe"), "MZ");

    // Seed a .cmd shim and a .bat shim in scratch-bin (and a .exe for a separate name).
    fs.writeFileSync(path.join(extraBinWsl, "shimonly.cmd"), "@echo off\r\n");
    fs.writeFileSync(path.join(extraBinWsl, "shimonly.bat"), "@echo off\r\n");
    fs.writeFileSync(path.join(extraBinWsl, "realexe.cmd"), "@echo off\r\n");
    fs.writeFileSync(path.join(extraBinWsl, "realexe.exe"), "MZ");

    const { transport } = wslWindowsTransport({
      homeWsl: scratchWsl,
      localAppDataWsl,
      appDataWsl,
      extraBinWsl,
    });
    const place = new SidekickWindowsPlace(
      { name: "WORKSTATION1", nodeId: "node-interop-cli" },
      {
        transport: () => transport,
        facts: () => ({ connected: true, platform: "win32", relay: true, connection: "c2" }),
      },
    );

    const fakeLocalDef: HarnessDefinition = {
      ...ANTIGRAVITY_HARNESS,
      install: {
        ...ANTIGRAVITY_HARNESS.install,
        binary: "fake-agy",
        computerPaths: { windows: ["%LOCALAPPDATA%\\fake-agy\\bin\\fake-agy.exe"] },
      },
      acp: { ...ANTIGRAVITY_HARNESS.acp, windows: { command: "fake-agy.exe", args: ["acp"] } },
    };
    const foundLocal = await place.findCli(fakeLocalDef);
    expect(foundLocal?.toLowerCase()).toBe(
      `${wslPathToWindows(localAppDataWsl)}\\fake-agy\\bin\\fake-agy.exe`.toLowerCase(),
    );

    // Shim-only binary on PATH is explicitly refused on real Windows.
    const shimOnlyDef: HarnessDefinition = {
      ...ANTIGRAVITY_HARNESS,
      install: { ...ANTIGRAVITY_HARNESS.install, binary: "shimonly", computerPaths: {} },
      acp: { ...ANTIGRAVITY_HARNESS.acp, windows: { command: "shimonly.exe", args: ["acp"] } },
    };
    await expect(place.findCli(shimOnlyDef)).rejects.toThrow(/\.cmd\/\.bat\/\.ps1 shim/u);

    // When both .cmd and .exe exist on PATH, real where.exe skips .cmd and picks .exe.
    const realExeDef: HarnessDefinition = {
      ...ANTIGRAVITY_HARNESS,
      install: { ...ANTIGRAVITY_HARNESS.install, binary: "realexe", computerPaths: {} },
      acp: { ...ANTIGRAVITY_HARNESS.acp, windows: { command: "realexe.exe", args: ["acp"] } },
    };
    const foundExe = await place.findCli(realExeDef);
    expect(foundExe).toMatch(/^[A-Za-z]:\\.+\\scratch-bin\\realexe\.exe$/iu);
    expect(fs.statSync(windowsPathToWsl(foundExe ?? "")).ino).toBe(
      fs.statSync(path.join(extraBinWsl, "realexe.exe")).ino,
    );
  }, 30_000);
});
