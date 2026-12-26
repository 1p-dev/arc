/**
 * A native Windows computer paired through Sidekick, as a place (`types.ts`): Win32 paths, `node -e` helpers (never
 * PowerShell, never `cmd.exe`), `C:\Windows\System32\where.exe` `.exe`-only resolution for Node and harness CLIs,
 * `%LOCALAPPDATA%` / `%APPDATA%` / `%USERPROFILE%` expansion for canon `install.computerPaths.windows`, and
 * `writePrivateFile` under `%USERPROFILE%\.player-one` via `icacls.exe`.
 *
 * ACL note: `writePrivateFile` idempotently tightens `%USERPROFILE%\.player-one` and the target folder with
 * `icacls.exe` (`/inheritance:r /grant:r *<SID>:(OI)(CI)F`) before creating the draft file, so the draft is written
 * into an already-tightened folder and then explicitly granted `*<SID>:(F)` before atomic rename. `ensureAgentHome`
 * likewise tightens `.player-one` and `agents\<id>` under `%LOCALAPPDATA%` (or `%USERPROFILE%` when the agent's folder
 * already lives there alone) with `/inheritance:r /grant:r *<SID>:(OI)(CI)F`. SYSTEM and Administrators can still read
 * via OS privileges, as root can on POSIX.
 */

import path from "node:path";
import { checkHarnessComputer, type HarnessComputerVerdict } from "../../../agents/harness-permissions/index.js";
import { harnessAgentHomeFolders } from "../../../agents/harnesses/agent-home-folders.js";
import type { HarnessDefinition } from "../../../canon/harnesses/index.js";
import { AcpRuntimeError } from "../../runtime/errors.js";
import { isComputerSpawnFailure } from "../computer-cli.js";
import { removeRemoteHarnessAgentHomes } from "../remote-agent-homes.js";
import { REMOTE_HARNESSES_FOLDER } from "../remote-folder.js";
import { ensureRemoteAgentHome, REMOTE_AGENTS_FOLDER } from "../remote-home.js";
import { registerRemoteKeyFileSink, type RemoteKeyFileSink } from "../remote-key-files.js";
import { HarnessRequestError } from "../request-error.js";
import type { AcpChannel, AcpLaunch, AcpTransport } from "../transport.js";
import { runOverTransport } from "./run.js";
import type { SidekickPlaceDeps } from "./sidekick-posix-place.js";
import type {
  HarnessPlace,
  PlaceAgent,
  PlaceCommand,
  PlaceFacts,
  PlaceKeyFileSinkParams,
  PlaceRunOptions,
  PlaceRunResult,
} from "./types.js";
import {
  isWindowsDrivePath,
  isWindowsSafeExe,
  validateWindowsComputerPath,
  WINDOWS_PATHS,
  WINDOWS_SHELL_SHIM,
  windowsPrivateRelativeSegments,
} from "./windows.js";

/**
 * Absolute path to `where.exe` (Sidekick spawns directly without a shell, so `%SystemRoot%` is not shell-expanded in
 * `argv[0]`). `where.exe` searches the current working directory first before `PATH`, which on this computer is
 * same-account and inside the trust line.
 */
export const WINDOWS_WHERE_EXE = "C:\\Windows\\System32\\where.exe";

/** The real path, as every script that makes a folder here answers: Arc compares the two. */
const HOME_SCRIPT = "process.stdout.write(require('node:fs').realpathSync(require('node:os').homedir()));";
const HOME_ANSWER_BYTES = 4096;
const LOOK_TIMEOUT_MS = 20_000;
const NOT_FOUND_CODE = 3;
const MAX_PRIVATE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_HARNESS_FILES = 16;

const HARNESS_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const HARNESS_FOLDER = /^[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-z0-9][a-z0-9._-]{0,63}){0,2}$/u;
const HARNESS_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/**
 * Checks canon `install.computerPaths.windows` entries on the computer, expanding ONLY `%LOCALAPPDATA%`, `%APPDATA%`
 * and `%USERPROFILE%` from `process.env`. Prints the first existing `.exe` file's path; exits 3 when none exists.
 */
export const WINDOWS_CLI_PATHS_SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const ROOTS = { LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA, USERPROFILE: process.env.USERPROFILE };",
  "for (const raw of process.argv.slice(1)) {",
  "  const m = /^%(LOCALAPPDATA|APPDATA|USERPROFILE)%\\\\(.+)$/i.exec(raw);",
  "  if (!m) continue;",
  "  const base = ROOTS[m[1].toUpperCase()];",
  "  if (!base || !/^[A-Za-z]:\\\\/.test(base)) continue;",
  "  const candidate = path.win32.resolve(base, m[2]);",
  "  if (!/\\.exe$/i.test(candidate)) continue;",
  "  try {",
  "    if (fs.statSync(candidate).isFile()) { process.stdout.write(candidate); process.exit(0); }",
  "  } catch {}",
  "}",
  `process.exit(${NOT_FOUND_CODE});`,
].join("\n");

/**
 * Shared preamble for Windows private-folder scripts: resolves `%USERPROFILE%`, `whoami.exe` SID, and `icacls.exe`,
 * and idempotently tightens `.player-one`, every newly created folder, and the target folder BEFORE any draft file is
 * created inside it.
 */
const WINDOWS_PRIVATE_PREAMBLE = [
  "const { execFileSync } = require('node:child_process');",
  "const fs = require('node:fs');",
  "const os = require('node:os');",
  "const path = require('node:path');",
  "const home = os.homedir();",
  "if (!/^[A-Za-z]:\\\\/.test(home)) throw new Error('invalid home');",
  "const sysRoot = process.env.SystemRoot && /^[A-Za-z]:\\\\/.test(process.env.SystemRoot) ? process.env.SystemRoot : 'C:\\\\Windows';",
  "const whoami = path.win32.join(sysRoot, 'System32', 'whoami.exe');",
  "const icacls = path.win32.join(sysRoot, 'System32', 'icacls.exe');",
  "const who = execFileSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true }).trim();",
  'const sidMatch = who.match(/,"(S-[0-9-]+)"$/);',
  "if (!sidMatch) throw new Error('could not read user SID');",
  "const sid = '*' + sidMatch[1];",
  "function ensureDirUnder(root, parts) {",
  "  let at = root;",
  "  const all = ['.player-one', ...parts];",
  "  for (let i = 0; i < all.length; i += 1) {",
  "    const part = all[i];",
  "    at = path.win32.join(at, part);",
  "    let created = false;",
  "    try { fs.mkdirSync(at); created = true; } catch (error) { if (error.code !== 'EEXIST') throw error; }",
  "    const st = fs.lstatSync(at);",
  "    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('not a real folder: ' + part);",
  "    if (created || i === 0 || i === all.length - 1) {",
  "      execFileSync(icacls, [at, '/inheritance:r', '/grant:r', sid + ':(OI)(CI)F'], { encoding: 'utf8', windowsHide: true });",
  "    }",
  "  }",
  "  return at;",
  "}",
  "function ensureDir(parts) { return ensureDirUnder(home, parts); }",
];

/**
 * Writes stdin bytes to `<home>\.player-one\<segments...>` on Windows: idempotently tightens `.player-one` and the
 * target folder (`icacls.exe`, `/inheritance:r /grant:r *<SID>:(OI)(CI)F`) before creating the draft file, then sets
 * `*<SID>:(F)` on the draft before atomic rename. Refuses symlinks/junctions on every directory on the way, and
 * unlinks any symlink at the target rather than writing through it.
 */
export const WINDOWS_WRITE_PRIVATE_FILE_SCRIPT = [
  "const crypto = require('node:crypto');",
  ...WINDOWS_PRIVATE_PREAMBLE,
  "const segments = process.argv.slice(1);",
  "if (segments.length < 1) throw new Error('missing file path');",
  "const data = fs.readFileSync(0);",
  "const at = ensureDir(segments.slice(0, -1));",
  "const name = segments[segments.length - 1];",
  "const target = path.win32.join(at, name);",
  "const draft = path.win32.join(at, '.' + name + '.' + crypto.randomUUID());",
  "fs.writeFileSync(draft, data, { flag: 'wx' });",
  "try {",
  "  execFileSync(icacls, [draft, '/inheritance:r', '/grant:r', sid + ':(F)'], { encoding: 'utf8', windowsHide: true });",
  "  let existing;",
  "  try { existing = fs.lstatSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }",
  "  if (existing) {",
  "    if (existing.isSymbolicLink()) fs.unlinkSync(target);",
  "    else if (existing.isDirectory()) throw new Error('target is a directory');",
  "  }",
  "  fs.renameSync(draft, target);",
  "} catch (error) {",
  "  try { fs.unlinkSync(draft); } catch {}",
  "  throw error;",
  "}",
  "process.stdout.write(fs.realpathSync(target));",
].join("\n");

/** Ensures an empty private harness folder under `<home>\.player-one\harnesses\...` with tightened ACLs. */
const WINDOWS_ENSURE_PRIVATE_FOLDER_SCRIPT = [
  ...WINDOWS_PRIVATE_PREAMBLE,
  "const at = ensureDir(process.argv.slice(1));",
  "process.stdout.write(fs.realpathSync(at));",
].join("\n");

/**
 * Ensures `<root>\.player-one\agents\<id>` on Windows with owner-only ACLs (`icacls.exe`,
 * `/inheritance:r /grant:r *<SID>:(OI)(CI)F`): uses `%LOCALAPPDATA%` for new agents and whenever a `%LOCALAPPDATA%`
 * folder already exists, keeping `%USERPROFILE%` when only the home folder exists.
 */
export const WINDOWS_ENSURE_AGENT_HOME_SCRIPT = [
  ...WINDOWS_PRIVATE_PREAMBLE,
  "const agentId = process.argv[1];",
  "if (!agentId) throw new Error('missing agent id');",
  `const parts = [${REMOTE_AGENTS_FOLDER.slice(1)
    .map((part) => JSON.stringify(part))
    .join(", ")}, agentId];`,
  "const under = (root) => path.win32.join(root, '.player-one', ...parts);",
  "const inHome = under(home);",
  "const local = process.env.LOCALAPPDATA;",
  "const inLocal = local && /^[A-Za-z]:\\\\/.test(local) && fs.existsSync(local) ? under(local) : undefined;",
  "const root = inLocal && (fs.existsSync(inLocal) || !fs.existsSync(inHome)) ? local : home;",
  "const at = ensureDirUnder(root, parts);",
  "process.stdout.write(fs.realpathSync(at));",
].join("\n");

const foundWindowsCli = new Map<string, Promise<string>>();
const cliKeyOf = (nodeId: string, exeName: string) => `${nodeId}\u0000${exeName.toLowerCase()}`;

export function resetWindowsCliForTests(): void {
  foundWindowsCli.clear();
}

function windowsExeName(definition: Pick<HarnessDefinition, "install" | "acp">): string {
  const winCmd = definition.acp.windows?.command;
  if (winCmd && !winCmd.includes("\\") && !winCmd.includes("/") && isWindowsSafeExe(winCmd)) {
    return winCmd;
  }
  const binary = definition.install.binary;
  return /\.exe$/iu.test(binary) ? binary : `${binary}.exe`;
}

function shouldFindWindowsCli(definition: Pick<HarnessDefinition, "install" | "acp">): boolean {
  if ((definition.install.computerPaths?.windows?.length ?? 0) > 0) {
    return true;
  }
  const winCmd = definition.acp.windows?.command;
  if (!winCmd) {
    return false;
  }
  return winCmd.toLowerCase() === `${definition.install.binary.toLowerCase()}.exe`;
}

/**
 * Picks the first valid Windows drive path ending in `exeName` from `where.exe` output, refusing `.cmd`/`.bat`/`.ps1`
 * shims and non-`.exe` matches.
 */
export function parseWindowsWhereExe(answer: string, exeName: string): { found?: string; sawShim: boolean } {
  const want = exeName.toLowerCase();
  let sawShim = false;
  for (const rawLine of answer.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    if (WINDOWS_SHELL_SHIM.test(line)) {
      sawShim = true;
      continue;
    }
    if (!isWindowsDrivePath(line) || !isWindowsSafeExe(line)) {
      continue;
    }
    if (path.win32.basename(line).toLowerCase() === want) {
      return { found: line, sawShim };
    }
  }
  return { sawShim };
}

export class SidekickWindowsPlace implements HarnessPlace {
  readonly kind = "sidekick" as const;
  readonly paths = WINDOWS_PATHS;
  readonly transport: AcpTransport;
  /** The home learnt there, and the connection it was learnt on. */
  private learntHome: { connection: string | undefined; home: string } | undefined;
  /** The `node.exe` learnt there, and the connection it was learnt on. */
  private learntNode: { connection: string | undefined; promise: Promise<string> } | undefined;

  constructor(
    readonly computer: { name: string; nodeId: string },
    private readonly deps: SidekickPlaceDeps,
  ) {
    this.transport = deps.transport(computer.nodeId);
  }

  get id(): string {
    return this.computer.nodeId;
  }

  get facts(): PlaceFacts {
    const facts = this.deps.facts(this.computer.nodeId);
    const home =
      this.learntHome && this.learntHome.connection === facts.connection && facts.connected
        ? this.learntHome.home
        : undefined;
    return {
      os: "windows",
      wsl: false,
      shell: "none",
      ...(home !== undefined ? { home } : {}),
      connected: facts.connected,
      ...(facts.sidekickVersion ? { sidekickVersion: facts.sidekickVersion } : {}),
      relay: facts.relay === true ? "pipe" : "none",
    };
  }

  /**
   * Default working directory for helpers: omitted until `facts.home` is known (Sidekick refuses `/` on Windows and
   * starts the child in its own folder when `cwd` is absent), then the account's home.
   */
  private defaultCwd(): string | undefined {
    const facts = this.deps.facts(this.computer.nodeId);
    return this.learntHome && this.learntHome.connection === facts.connection && facts.connected
      ? this.learntHome.home
      : undefined;
  }

  /** Resolves `node.exe` via `where.exe`, cached per Sidekick connection; refuses `.cmd`/`.bat` shims. */
  async findNode(): Promise<string> {
    const { connection } = this.deps.facts(this.computer.nodeId);
    if (this.learntNode && this.learntNode.connection === connection) {
      return await this.learntNode.promise;
    }
    const lookup = (async (): Promise<string> => {
      const result = await runOverTransport({
        transport: this.transport,
        defaultCwd: this.defaultCwd(),
        command: { argv: [WINDOWS_WHERE_EXE, "node.exe"] },
        options: { maxAnswerBytes: HOME_ANSWER_BYTES, timeoutMs: LOOK_TIMEOUT_MS },
      });
      const parsed = parseWindowsWhereExe(result.answer, "node.exe");
      if (result.code !== 0 || !parsed.found) {
        throw new HarnessRequestError(
          `Node.js (node.exe) was not found on ${this.computer.name} (exit ${result.code ?? "none"}). Install Node.js there for the account Sidekick runs as.`,
          { cause: undefined, ...(result.stderr ? { stderr: result.stderr } : {}) },
        );
      }
      return parsed.found;
    })();
    this.learntNode = { connection, promise: lookup };
    lookup.catch(() => {
      if (this.learntNode?.promise === lookup) {
        this.learntNode = undefined;
      }
    });
    return await lookup;
  }

  /** The account's home (`%USERPROFILE%`), asked once per Sidekick connection. */
  async home(): Promise<string> {
    const { connection } = this.deps.facts(this.computer.nodeId);
    if (this.learntHome && this.learntHome.connection === connection) {
      return this.learntHome.home;
    }
    const { code, answer, stderr } = await this.run(
      { script: HOME_SCRIPT, args: [] },
      { maxAnswerBytes: HOME_ANSWER_BYTES },
    );
    const home = answer.trim();
    if (code !== 0 || !this.paths.isAbsolute(home)) {
      throw new HarnessRequestError(
        `The account's home on ${this.computer.name} could not be read (exit ${code ?? "none"}). Is Node.js installed there for the account Sidekick runs as?`,
        { cause: undefined, ...(stderr ? { stderr } : {}) },
      );
    }
    this.learntHome = { connection, home };
    return home;
  }

  async open(launch: AcpLaunch): Promise<AcpChannel> {
    return await this.transport.open(launch);
  }

  async run(command: PlaceCommand, options: PlaceRunOptions): Promise<PlaceRunResult> {
    return await runOverTransport({
      transport: this.transport,
      ...("script" in command ? { node: await this.findNode() } : {}),
      defaultCwd: this.defaultCwd(),
      command,
      options,
    });
  }

  adapterCommand(definition: HarnessDefinition): { command: string; args: string[] } {
    const win = definition.acp.windows;
    if (!win) {
      throw new Error(`${definition.displayName} has no Windows ACP launch.`);
    }
    if (!isWindowsSafeExe(win.command)) {
      throw new Error(
        `${definition.displayName}'s Windows ACP command must be a .exe (never cmd.exe or a shim): ${win.command}`,
      );
    }
    return { command: win.command, args: [...win.args] };
  }

  async findCli(definition: HarnessDefinition): Promise<string | undefined> {
    if (!shouldFindWindowsCli(definition)) {
      return undefined;
    }
    const exeName = windowsExeName(definition);
    const key = cliKeyOf(this.computer.nodeId, exeName);
    let pending = foundWindowsCli.get(key);
    if (!pending) {
      const looking = this.lookForCli(definition, exeName);
      pending = looking;
      foundWindowsCli.set(key, looking);
      looking.catch(() => {
        if (foundWindowsCli.get(key) === looking) {
          foundWindowsCli.delete(key);
        }
      });
    }
    return await pending;
  }

  private async lookForCli(definition: HarnessDefinition, exeName: string): Promise<string> {
    const patterns = (definition.install.computerPaths?.windows ?? []).map(validateWindowsComputerPath);
    if (patterns.length > 0) {
      const result = await this.run(
        { script: WINDOWS_CLI_PATHS_SCRIPT, args: patterns },
        { maxAnswerBytes: HOME_ANSWER_BYTES, timeoutMs: LOOK_TIMEOUT_MS },
      );
      const answer = result.answer.trim();
      if (result.code === 0) {
        if (
          !isWindowsDrivePath(answer) ||
          !isWindowsSafeExe(answer) ||
          path.win32.basename(answer).toLowerCase() !== exeName.toLowerCase()
        ) {
          throw new AcpRuntimeError(
            "ACP_SESSION_INIT_FAILED",
            `Arc could not find ${definition.displayName} on ${this.computer.name} (unexpected path).`,
          );
        }
        return answer;
      }
      if (result.code !== NOT_FOUND_CODE) {
        throw new AcpRuntimeError(
          "ACP_SESSION_INIT_FAILED",
          `Arc could not find ${definition.displayName} on ${this.computer.name} (exit ${result.code ?? "none"}).`,
        );
      }
    }
    const whereResult = await this.run(
      { argv: [WINDOWS_WHERE_EXE, definition.install.binary] },
      { maxAnswerBytes: HOME_ANSWER_BYTES, timeoutMs: LOOK_TIMEOUT_MS },
    );
    const parsed = parseWindowsWhereExe(whereResult.answer, exeName);
    if (whereResult.code === 0 && parsed.found) {
      return parsed.found;
    }
    if (parsed.sawShim) {
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        `${definition.displayName} on ${this.computer.name} resolved only to a .cmd/.bat/.ps1 shim, which Arc refuses on Windows (only a .exe is started, never through cmd.exe).`,
      );
    }
    const searched = [...patterns, "PATH"].join(", ");
    const skill = definition.setupSkill ? `; the ${definition.setupSkill} skill installs it` : "";
    throw new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      `${definition.displayName} is not installed for the account Sidekick runs as on ${this.computer.name} (looked in ${searched})${skill}.`,
    );
  }

  forgetCli(definition: HarnessDefinition, error: unknown): boolean {
    if (!shouldFindWindowsCli(definition) || !isComputerSpawnFailure(error)) {
      return false;
    }
    foundWindowsCli.delete(cliKeyOf(this.computer.nodeId, windowsExeName(definition)));
    return true;
  }

  /** Native Windows does not use POSIX `$HOME/.local/bin`. */
  async launchEnv(): Promise<Readonly<Record<string, string>>> {
    return {};
  }

  async ensureAgentHome(agentId: string): Promise<string> {
    return await (this.deps.ensureHome ?? ensureRemoteAgentHome)({
      transport: this.transport,
      place: this,
      nodeId: this.computer.nodeId,
      agentId,
      script: WINDOWS_ENSURE_AGENT_HOME_SCRIPT,
    });
  }

  async writePrivateFile(filePath: string, bytes: Uint8Array): Promise<string> {
    if (bytes.byteLength > MAX_PRIVATE_FILE_BYTES) {
      throw new Error("A private file Arc writes on a computer is at most 4 MiB.");
    }
    const needsHome =
      isWindowsDrivePath(filePath) ||
      filePath.startsWith("/") ||
      filePath.startsWith("\\") ||
      /^[A-Za-z]:/u.test(filePath);
    const home = needsHome ? await this.home() : undefined;
    const segments = windowsPrivateRelativeSegments(filePath, home);
    const { code, answer, stderr } = await this.run(
      { script: WINDOWS_WRITE_PRIVATE_FILE_SCRIPT, args: segments },
      { input: bytes, maxAnswerBytes: HOME_ANSWER_BYTES },
    );
    const written = answer.trim();
    const expectedTail = `\\.player-one\\${segments.join("\\")}`;
    if (code !== 0 || !this.paths.isAbsolute(written) || !written.toLowerCase().endsWith(expectedTail.toLowerCase())) {
      throw new HarnessRequestError(
        `A private file could not be written on ${this.computer.name} (exit ${code ?? "none"}).`,
        { cause: undefined, ...(stderr ? { stderr } : {}) },
      );
    }
    return written;
  }

  async writeHarnessFolder(params: {
    harness: string;
    folder: string;
    files: Readonly<Record<string, string>>;
  }): Promise<string> {
    if (this.deps.writeFolder) {
      return await this.deps.writeFolder({ transport: this.transport, place: this, ...params });
    }
    if (
      !HARNESS_ID.test(params.harness) ||
      !HARNESS_FOLDER.test(params.folder) ||
      params.folder.split("/").includes("..")
    ) {
      throw new Error(`"${params.harness}/${params.folder}" is not a folder Arc writes on a computer.`);
    }
    const entries = Object.entries(params.files);
    if (entries.length > MAX_HARNESS_FILES || entries.some(([name]) => !HARNESS_FILE.test(name))) {
      throw new Error("A file Arc writes on a computer is named by itself, and there are at most 16 of them.");
    }
    const totalBytes = entries.reduce((sum, [, content]) => sum + Buffer.byteLength(content, "utf8"), 0);
    if (totalBytes > MAX_PRIVATE_FILE_BYTES) {
      throw new Error("The files Arc writes on a computer are at most 4 MiB together.");
    }
    const folderSegments = [REMOTE_HARNESSES_FOLDER[1], params.harness, ...params.folder.split("/")];
    if (entries.length === 0) {
      const { code, answer, stderr } = await this.run(
        { script: WINDOWS_ENSURE_PRIVATE_FOLDER_SCRIPT, args: folderSegments },
        { maxAnswerBytes: HOME_ANSWER_BYTES },
      );
      const written = answer.trim();
      const expectedTail = `\\.player-one\\${folderSegments.join("\\")}`;
      if (
        code !== 0 ||
        !this.paths.isAbsolute(written) ||
        !written.toLowerCase().endsWith(expectedTail.toLowerCase())
      ) {
        throw new HarnessRequestError(
          `Arc's files for ${params.harness} could not be written on ${this.computer.name} (exit ${code ?? "none"}).`,
          { cause: undefined, ...(stderr ? { stderr } : {}) },
        );
      }
      return written;
    }
    let dir = "";
    for (const [name, content] of entries) {
      const rel = [...folderSegments, name].join("\\");
      const writtenFile = await this.writePrivateFile(rel, Buffer.from(content, "utf8"));
      dir = path.win32.dirname(writtenFile);
    }
    return dir;
  }

  async removeHarnessEndpointFolder(params: { harness: string; folder: string }): Promise<boolean> {
    if (this.deps.removeFolder) {
      return await this.deps.removeFolder(params);
    }
    const removed = await removeRemoteHarnessAgentHomes({
      transport: this.transport,
      place: this,
      homes: [{ harness: params.harness, folder: params.folder }],
    });
    return removed.length > 0;
  }

  async removeAgentHomes(agentId: string): Promise<string[]> {
    return await removeRemoteHarnessAgentHomes({
      transport: this.transport,
      place: this,
      homes: harnessAgentHomeFolders(agentId),
    });
  }

  keyFileSink(params: PlaceKeyFileSinkParams): RemoteKeyFileSink {
    return registerRemoteKeyFileSink(params);
  }

  check(definition: HarnessDefinition, agent: PlaceAgent): HarnessComputerVerdict {
    return checkHarnessComputer({
      definition,
      computer: {
        ...this.computer,
        reach: agent.reach,
        ...(agent.ordinaryAgent ? { ordinaryAgent: true } : {}),
      },
      facts: this.deps.facts(this.computer.nodeId),
      agentId: agent.agentId,
    });
  }
}
