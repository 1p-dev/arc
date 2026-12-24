/**
 * Where a harness's adapter runs, as one object: the place layer (Websites `arc/work/A-1126-38/structure.md`, section
 * 4). A place says what it is (`facts`), how its paths are made (`paths`), starts the adapter (`open`), runs Arc's
 * own short helpers there (`run`), and does the few things a session needs there: finds the harness's CLI, makes the
 * agent's folder, writes Arc's folder for the harness, removes the agent's homes, writes key files, and says whether
 * the harness may start there at all (`check`).
 *
 * `GatewayPlace` (`gateway-place.ts`) is this installation; `SidekickPosixPlace` (`sidekick-posix-place.ts`) is a
 * Linux, macOS or WSL computer paired through Sidekick; `SidekickWindowsPlace` (`sidekick-windows-place.ts`) is a
 * native Windows computer paired through Sidekick. `placeFor` (`place-for.ts`) chooses between them.
 */

import type { HarnessDefinition } from "../../../canon/harnesses/index.js";
import type { ComputerNodeScriptResult } from "../computer-node-script.js";
import type { RemoteKeyFileSink } from "../remote-key-files.js";
import type { AcpChannel, AcpChannelKeyFiles, AcpLaunch, AcpLaunchKey, AcpTransport } from "../transport.js";

/** What kind of place it is: this installation, a computer paired through Sidekick, or (later) a server over SSH. */
export type PlaceKind = "gateway" | "sidekick" | "ssh";

/** The operating system a place runs, in Arc's words. */
export type PlaceOs = "linux" | "macos" | "windows" | "unknown";

/** How Arc's MCP bridge there reaches the session's relay: a Unix socket, a named pipe, a TCP port, or not at all. */
export type PlaceRelay = "unix" | "pipe" | "tcp" | "none";

/** What Arc knows about a place now. Read again on every use: a computer's connection comes and goes. */
export type PlaceFacts = {
  os: PlaceOs;
  /** WSL, which Sidekick reports as Linux: not told apart yet, so always false for now. */
  wsl: boolean;
  /** The shell Arc's own short commands run under there, when one does (the look for a CLI). */
  shell: string;
  /** The account's home there, when it is known without asking. */
  home?: string;
  connected: boolean;
  /** Its Sidekick's version, when it reports one; none on this installation. */
  sidekickVersion?: string;
  relay: PlaceRelay;
};

/** How a place's paths are made: its own separators and rules, never the gateway's. */
export type PlacePaths = {
  /** The place's separator: `/` on POSIX. */
  sep: string;
  join(...parts: string[]): string;
  isAbsolute(value: string): boolean;
  /** The agent's own folder there, when it is known without asking the place. */
  agentHome(agentId: string): string | undefined;
  /**
   * The harness's root of settings homes for Arc's endpoint there. `root` is the folder of Arc's for harnesses there
   * (on a computer, `HarnessComputerSide.harnessesRoot`); this installation's state folder when left out.
   */
  endpointHome(harness: string, root?: string): string;
};

/** A place by name only, as an agent's row resolves it: the gateway, or the computer its row names. */
export type PlaceRef = { kind: "gateway" } | { kind: "sidekick"; name: string; nodeId: string };

/** The agent the check is for: its id, for the sentence, and its reach, which the operator chose. */
export type PlaceAgent = { agentId: string; reach: "folder" | "computer"; ordinaryAgent?: boolean };

/** Whether the harness may start there, and with which reach; or the sentence that says why not. */
export type PlaceVerdict = { ok: true; reach?: "folder" | "computer" } | { ok: false; error: string };

/** One of Arc's own short helpers: a `node -e` script with its words, or one fixed command as an argv. */
export type PlaceCommand = { script: string; args: readonly string[] } | { argv: readonly [string, ...string[]] };

export type PlaceRunOptions = {
  input?: Uint8Array;
  /** Where it runs; the place's own default when left out (`/` on a POSIX computer). */
  cwd?: string;
  /** Non-secret environment variables merged into the command's launch on the place. */
  env?: Readonly<Record<string, string>>;
  maxAnswerBytes: number;
  timeoutMs?: number;
};

/** Its exit and its output, decoded as UTF-8 with every `\r\n` made `\n` by the place, so no caller does it. */
export type PlaceRunResult = ComputerNodeScriptResult;

/** What Arc's helpers on a computer (`remote-home.ts`, `remote-folder.ts`, ...) need of its place. */
export type PlaceHelperHost = Pick<HarnessPlace, "run" | "paths">;

export type PlaceKeyFileSinkParams = {
  sessionKey: string;
  recipient: string;
  tag: string;
  open: () => Promise<AcpChannelKeyFiles | null>;
  openWithKeys?: (keys: readonly AcpLaunchKey[]) => Promise<{ openKeyPaths?: Readonly<Record<string, string>> } | null>;
  supportsOpenKeys?: () => boolean;
};

export interface HarnessPlace extends AcpTransport {
  readonly kind: PlaceKind;
  readonly facts: PlaceFacts;
  readonly paths: PlacePaths;
  /** The transport the place starts processes through: what `open` and `run` go over. */
  readonly transport: AcpTransport;
  /** Starts the adapter there. The relay's address, when the launch asked for one, rides on the channel. */
  open(launch: AcpLaunch): Promise<AcpChannel>;
  run(command: PlaceCommand, options: PlaceRunOptions): Promise<PlaceRunResult>;
  /** The Node that `run`'s scripts and Arc's MCP bridge there are started with. */
  findNode(): Promise<string>;
  /**
   * The account's home there: learnt by the first ask, then kept until the place's connection changes. `facts.home`
   * says it once known.
   */
  home(): Promise<string>;
  /** The adapter's command and arguments for this place (never through a shell), before `findCli` resolves its path. */
  adapterCommand(definition: HarnessDefinition): { command: string; args: string[] };
  /**
   * Place-side environment variables to merge into the adapter's launch (for example, adding `$HOME/.local/bin` to
   * `PATH` on a POSIX computer whose Sidekick service runs with a non-login `PATH`). Empty when nothing is needed.
   */
  launchEnv(): Promise<Readonly<Record<string, string>>>;
  /** The harness's CLI there by absolute path, for a harness Arc finds; none where it is resolved by name. */
  findCli(definition: HarnessDefinition): Promise<string | undefined>;
  /** After a launch failed: forgets the CLI's path when it could not be started by it; answers whether it did. */
  forgetCli(definition: HarnessDefinition, error: unknown): boolean;
  /** The agent's own folder there, made when it is missing; answers its path. */
  ensureAgentHome(agentId: string): Promise<string>;
  /**
   * Writes `bytes` privately under `.player-one` on places that implement it (`SidekickWindowsPlace` via `icacls.exe`,
   * replacing any link rather than following it); answers its real path.
   */
  writePrivateFile?(filePath: string, bytes: Uint8Array): Promise<string>;
  /** Writes `files` into Arc's folder `folder` for `harness` there; answers its real path. */
  writeHarnessFolder(params: {
    harness: string;
    folder: string;
    files: Readonly<Record<string, string>>;
  }): Promise<string>;
  /** Deletes one per-session folder inside Arc's endpoint root for `harness` there; answers whether it was removed. */
  removeHarnessEndpointFolder(params: { harness: string; folder: string }): Promise<boolean>;
  /** Deletes the agent's own harness homes there; answers the harnesses whose home was there and went. */
  removeAgentHomes(agentId: string): Promise<string[]>;
  /** Where a session's key files go there, through its stream; none where the Vault's own launcher writes them. */
  keyFileSink(params: PlaceKeyFileSinkParams): RemoteKeyFileSink | undefined;
  check(definition: HarnessDefinition, agent: PlaceAgent): PlaceVerdict;
}
