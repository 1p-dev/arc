/**
 * A Linux, macOS or WSL computer paired through Sidekick, as a place (`types.ts`): the Sidekick transport to it, and
 * Arc's helpers there (`remote-home.ts`, `remote-folder.ts`, `remote-agent-homes.ts`, `remote-key-files.ts`,
 * `computer-cli.ts`, `computer-node-script.ts`), each called as before. Its paths are POSIX paths.
 */

import { checkHarnessComputer, type HarnessComputerVerdict } from "../../../agents/harness-permissions/index.js";
import { harnessAgentHomeFolders } from "../../../agents/harnesses/agent-home-folders.js";
import type { HarnessDefinition } from "../../../canon/harnesses/index.js";
import { platformOf } from "../../../machines/platform.js";
import {
  COMPUTER_CLI_SHELL,
  findComputerCli,
  forgetComputerCli,
  harnessCliIsFoundOnComputer,
  isComputerSpawnFailure,
} from "../computer-cli.js";
import type { HarnessComputerDeps } from "../computer-session.js";
import { harnessAdapterCommand } from "../launch.js";
import { removeRemoteHarnessAgentHomes } from "../remote-agent-homes.js";
import { writeRemoteHarnessFolder } from "../remote-folder.js";
import { ensureRemoteAgentHome } from "../remote-home.js";
import { registerRemoteKeyFileSink, type RemoteKeyFileSink } from "../remote-key-files.js";
import { HarnessRequestError } from "../request-error.js";
import type { AcpChannel, AcpLaunch, AcpTransport } from "../transport.js";
import { POSIX_DEFAULT_CWD, POSIX_NODE, POSIX_PATHS } from "./posix.js";
import { runOverTransport } from "./run.js";
import type {
  HarnessPlace,
  PlaceAgent,
  PlaceCommand,
  PlaceFacts,
  PlaceKeyFileSinkParams,
  PlaceRunOptions,
  PlaceRunResult,
} from "./types.js";

/** What the place needs from the gateway: the computer deps a harness session on a computer already had. */
export type SidekickPlaceDeps = Pick<
  HarnessComputerDeps,
  "transport" | "facts" | "ensureHome" | "writeFolder" | "removeFolder" | "launchEnv"
>;

/** Prints the account's home there, and nothing else. */
const HOME_SCRIPT = "process.stdout.write(require('node:os').homedir());";
const HOME_ANSWER_BYTES = 4096;

/** Prefix used to distinguish a valid PATH probe answer from unrelated output. */
const LOCAL_BIN_PATH_PREFIX = "PATH=";
const LAUNCH_ENV_ANSWER_BYTES = 16_384;
const LAUNCH_ENV_TIMEOUT_MS = 10_000;

/**
 * Prints `PATH=<home>/.local/bin:<PATH>` when `$HOME/.local/bin` exists as a directory on the computer and is not
 * already on `PATH`; prints nothing otherwise. Sidekick on POSIX/WSL runs under a non-login environment whose `PATH`
 * omits `~/.local/bin` (where `gh` and user CLIs live), so harness child shells fail without it.
 */
export const POSIX_LOCAL_BIN_PATH_SCRIPT = [
  "const fs = require('node:fs');",
  "const os = require('node:os');",
  "const path = require('node:path');",
  "const home = os.homedir();",
  "if (!home || !home.startsWith('/')) process.exit(0);",
  "const localBin = path.posix.join(home, '.local', 'bin');",
  "const current = process.env.PATH || '';",
  "const entries = current.split(':').filter(Boolean);",
  "if (entries.includes(localBin)) process.exit(0);",
  "try {",
  "  if (fs.statSync(localBin).isDirectory()) {",
  `    process.stdout.write(${JSON.stringify(LOCAL_BIN_PATH_PREFIX)} + (current ? localBin + ':' + current : localBin));`,
  "  }",
  "} catch {}",
].join(" ");

export class SidekickPosixPlace implements HarnessPlace {
  readonly kind = "sidekick" as const;
  readonly paths = POSIX_PATHS;
  readonly transport: AcpTransport;
  /** The home learnt there, and the connection it was learnt on. */
  private learnt: { connection: string | undefined; home: string } | undefined;
  /** The extra launch environment learnt there (e.g. PATH with ~/.local/bin), and the connection it was learnt on. */
  private learntLaunchEnv: { connection: string | undefined; env: Readonly<Record<string, string>> } | undefined;

  constructor(
    readonly computer: { name: string; nodeId: string },
    private readonly deps: SidekickPlaceDeps,
  ) {
    this.transport = deps.transport(computer.nodeId);
  }

  /** The node id: what the computer's sign-in, usage and found CLIs are keyed by. */
  get id(): string {
    return this.computer.nodeId;
  }

  get facts(): PlaceFacts {
    const facts = this.deps.facts(this.computer.nodeId);
    const home = this.learnt?.connection === facts.connection && facts.connected ? this.learnt?.home : undefined;
    return {
      os: platformOf(facts.platform),
      wsl: false,
      shell: COMPUTER_CLI_SHELL,
      ...(home !== undefined ? { home } : {}),
      connected: facts.connected,
      ...(facts.sidekickVersion ? { sidekickVersion: facts.sidekickVersion } : {}),
      relay: facts.relay === true ? "unix" : "none",
    };
  }

  async findNode(): Promise<string> {
    return POSIX_NODE;
  }

  /** The account's home: asked once per connection of its Sidekick, since a reconnect may be another account's. */
  async home(): Promise<string> {
    const { connection } = this.deps.facts(this.computer.nodeId);
    if (this.learnt && this.learnt.connection === connection) {
      return this.learnt.home;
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
    this.learnt = { connection, home };
    return home;
  }

  async open(launch: AcpLaunch): Promise<AcpChannel> {
    return await this.transport.open(launch);
  }

  async run(command: PlaceCommand, options: PlaceRunOptions): Promise<PlaceRunResult> {
    return await runOverTransport({
      transport: this.transport,
      ...("script" in command ? { node: await this.findNode() } : {}),
      defaultCwd: POSIX_DEFAULT_CWD,
      command,
      options,
    });
  }

  adapterCommand(definition: HarnessDefinition): { command: string; args: string[] } {
    return harnessAdapterCommand(definition);
  }

  /**
   * Extra launch environment for this POSIX computer: prepends `$HOME/.local/bin` to the computer's `PATH` when that
   * directory exists and is not already on `PATH`. Cached per Sidekick connection; fails open to `{}` so a probe
   * error never blocks starting a harness.
   */
  async launchEnv(): Promise<Readonly<Record<string, string>>> {
    if (this.deps.launchEnv) {
      return await this.deps.launchEnv();
    }
    const { connection } = this.deps.facts(this.computer.nodeId);
    if (this.learntLaunchEnv && this.learntLaunchEnv.connection === connection) {
      return this.learntLaunchEnv.env;
    }
    let result: PlaceRunResult;
    try {
      result = await this.run(
        { script: POSIX_LOCAL_BIN_PATH_SCRIPT, args: [] },
        { maxAnswerBytes: LAUNCH_ENV_ANSWER_BYTES, timeoutMs: LAUNCH_ENV_TIMEOUT_MS },
      );
    } catch {
      return {};
    }
    if (result.code !== 0) {
      return {};
    }
    const answer = result.answer;
    if (answer === "") {
      this.learntLaunchEnv = { connection, env: {} };
      return {};
    }
    if (!answer.startsWith(LOCAL_BIN_PATH_PREFIX)) {
      return {};
    }
    const nextPath = answer.slice(LOCAL_BIN_PATH_PREFIX.length);
    if (
      !nextPath ||
      !this.paths.isAbsolute(nextPath) ||
      ["\n", "\r", "\u0000"].some((character) => nextPath.includes(character))
    ) {
      return {};
    }
    const env: Readonly<Record<string, string>> = { PATH: nextPath };
    this.learntLaunchEnv = { connection, env };
    return env;
  }

  async findCli(definition: HarnessDefinition): Promise<string | undefined> {
    if (!harnessCliIsFoundOnComputer(definition)) {
      return undefined;
    }
    return await findComputerCli(definition, { transport: this.transport, place: this, computer: this.computer });
  }

  forgetCli(definition: HarnessDefinition, error: unknown): boolean {
    if (!harnessCliIsFoundOnComputer(definition) || !isComputerSpawnFailure(error)) {
      return false;
    }
    forgetComputerCli(this.computer.nodeId, definition.install.binary);
    return true;
  }

  async ensureAgentHome(agentId: string): Promise<string> {
    return await (this.deps.ensureHome ?? ensureRemoteAgentHome)({
      transport: this.transport,
      place: this,
      nodeId: this.computer.nodeId,
      agentId,
    });
  }

  async writeHarnessFolder(params: {
    harness: string;
    folder: string;
    files: Readonly<Record<string, string>>;
  }): Promise<string> {
    return await (this.deps.writeFolder ?? writeRemoteHarnessFolder)({
      transport: this.transport,
      place: this,
      ...params,
    });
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
