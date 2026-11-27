/**
 * A Linux, macOS or WSL computer paired through Sidekick, as a place (`types.ts`): the Sidekick transport to it, and
 * Arc's helpers there (`remote-home.ts`, `remote-folder.ts`, `remote-agent-homes.ts`, `remote-key-files.ts`,
 * `computer-cli.ts`, `computer-node-script.ts`), each called as before. Its paths are POSIX paths.
 */

import path from "node:path";
import {
  checkHarnessComputer,
  type HarnessComputerVerdict,
  platformOf,
} from "../../../agents/harness-permissions/index.js";
import { harnessAgentHomeFolders } from "../../../agents/harnesses/agent-home-folders.js";
import type { HarnessDefinition } from "../../../canon/harnesses/index.js";
import {
  COMPUTER_CLI_SHELL,
  findComputerCli,
  forgetComputerCli,
  harnessCliIsFoundOnComputer,
  isComputerSpawnFailure,
} from "../computer-cli.js";
import { runComputerCommand, runComputerNodeScript } from "../computer-node-script.js";
import type { HarnessComputerDeps } from "../computer-session.js";
import { removeRemoteHarnessAgentHomes } from "../remote-agent-homes.js";
import { writeRemoteHarnessFolder } from "../remote-folder.js";
import { ensureRemoteAgentHome } from "../remote-home.js";
import { registerRemoteKeyFileSink, type RemoteKeyFileSink } from "../remote-key-files.js";
import { remoteEndpointRoot } from "../session-facts.js";
import type { AcpChannel, AcpLaunch, AcpTransport } from "../transport.js";
import type {
  HarnessPlace,
  PlaceAgent,
  PlaceCommand,
  PlaceFacts,
  PlaceKeyFileSinkParams,
  PlacePaths,
  PlaceRunOptions,
  PlaceRunResult,
} from "./types.js";

/** What the place needs from the gateway: the computer deps a harness session on a computer already had. */
export type SidekickPlaceDeps = Pick<HarnessComputerDeps, "transport" | "facts" | "ensureHome" | "writeFolder">;

const POSIX_PATHS: PlacePaths = {
  join: (...parts) => path.posix.join(...parts),
  isAbsolute: (value) => path.posix.isAbsolute(value),
  // The folder is the answer of the helper that makes it (`remote-home.ts`): it is not known before.
  agentHome: () => undefined,
  endpointHome: (harness, root) => {
    if (root === undefined) {
      throw new Error(
        "A computer's settings homes are under its own folder of Arc's for harnesses, which was not given.",
      );
    }
    return remoteEndpointRoot(root, harness);
  },
};

export class SidekickPosixPlace implements HarnessPlace {
  readonly kind = "sidekick" as const;
  readonly paths = POSIX_PATHS;
  readonly transport: AcpTransport;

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
    return {
      os: platformOf(facts.platform),
      wsl: false,
      shell: COMPUTER_CLI_SHELL,
      connected: facts.connected,
      relay: facts.relay === true ? "unix" : "none",
    };
  }

  async open(launch: AcpLaunch): Promise<AcpChannel> {
    return await this.transport.open(launch);
  }

  async run(command: PlaceCommand, options: PlaceRunOptions): Promise<PlaceRunResult> {
    if ("script" in command) {
      return await runComputerNodeScript({ transport: this.transport, ...command, ...options });
    }
    const [name, ...args] = command.argv;
    return await runComputerCommand({ transport: this.transport, command: name, args, ...options });
  }

  async findCli(definition: HarnessDefinition): Promise<string | undefined> {
    if (!harnessCliIsFoundOnComputer(definition)) {
      return undefined;
    }
    return await findComputerCli(definition, { transport: this.transport, computer: this.computer });
  }

  forgetCli(definition: HarnessDefinition, error: unknown): boolean {
    if (!harnessCliIsFoundOnComputer(definition) || !isComputerSpawnFailure(error)) {
      return false;
    }
    forgetComputerCli(this.computer.nodeId, definition.install.binary);
    return true;
  }

  async ensureAgentHome(agentId: string): Promise<string> {
    return await (this.deps.ensureHome ?? ensureRemoteAgentHome)({ transport: this.transport, agentId });
  }

  async writeHarnessFolder(params: {
    harness: string;
    folder: string;
    files: Readonly<Record<string, string>>;
  }): Promise<string> {
    return await (this.deps.writeFolder ?? writeRemoteHarnessFolder)({ transport: this.transport, ...params });
  }

  async removeAgentHomes(agentId: string): Promise<string[]> {
    return await removeRemoteHarnessAgentHomes({ transport: this.transport, homes: harnessAgentHomeFolders(agentId) });
  }

  keyFileSink(params: PlaceKeyFileSinkParams): RemoteKeyFileSink {
    return registerRemoteKeyFileSink(params);
  }

  check(definition: HarnessDefinition, agent: PlaceAgent): HarnessComputerVerdict {
    return checkHarnessComputer({
      definition,
      computer: { ...this.computer, reach: agent.reach },
      facts: this.deps.facts(this.computer.nodeId),
      agentId: agent.agentId,
    });
  }
}
