/**
 * This installation, as a place (`types.ts`): the adapter is a child of the gateway (`transport-local.ts`). The agent's
 * home, Arc's folders for harnesses and key files are made by code of their own here (the start target,
 * `agents/harnesses/endpoint-home.ts`, the Vault's launcher), which this first step does not route through the place:
 * those methods say so rather than guess.
 */

import os from "node:os";
import path from "node:path";
import { harnessEndpointHome } from "../../../agents/harnesses/endpoint-home.js";
import type { HarnessDefinition } from "../../../canon/harnesses/index.js";
import { harnessAdapterCommand } from "../launch.js";
import { LocalProcessTransport } from "../transport-local.js";
import type { AcpChannel, AcpLaunch, AcpTransport } from "../transport.js";
import { runOverTransport } from "./run.js";
import type {
  HarnessPlace,
  PlaceCommand,
  PlaceFacts,
  PlaceOs,
  PlacePaths,
  PlaceRunOptions,
  PlaceRunResult,
  PlaceVerdict,
} from "./types.js";

const GATEWAY_PATHS: PlacePaths = {
  sep: path.sep,
  join: (...parts) => path.join(...parts),
  isAbsolute: (value) => path.isAbsolute(value),
  // The agent's home here is its workspace, which the start target resolves and proves (`start-target.ts`).
  agentHome: () => undefined,
  endpointHome: (harness, root) =>
    root === undefined ? harnessEndpointHome(harness) : harnessEndpointHome(harness, root),
};

function gatewayOs(): PlaceOs {
  switch (process.platform) {
    case "linux":
      return "linux";
    case "darwin":
      return "macos";
    case "win32":
      return "windows";
    default:
      return "unknown";
  }
}

function notThroughPlace(what: string): Error {
  return new Error(`${what} on this installation is not done through its place yet.`);
}

export class GatewayPlace implements HarnessPlace {
  readonly kind = "gateway" as const;
  readonly paths = GATEWAY_PATHS;
  readonly transport: AcpTransport;

  constructor(deps: { transport?: AcpTransport } = {}) {
    this.transport = deps.transport ?? new LocalProcessTransport();
  }

  get facts(): PlaceFacts {
    return { os: gatewayOs(), wsl: false, shell: "/bin/sh", home: os.homedir(), connected: true, relay: "unix" };
  }

  async open(launch: AcpLaunch): Promise<AcpChannel> {
    return await this.transport.open(launch);
  }

  /** Runs in the gateway's home when no folder is named. Nothing calls it here yet. */
  async run(command: PlaceCommand, options: PlaceRunOptions): Promise<PlaceRunResult> {
    return await runOverTransport({
      transport: this.transport,
      node: await this.findNode(),
      defaultCwd: os.homedir(),
      command,
      options,
    });
  }

  /** The gateway's own Node, as Arc's MCP bridge here has always been started with. */
  async findNode(): Promise<string> {
    return process.execPath;
  }

  async home(): Promise<string> {
    return os.homedir();
  }

  adapterCommand(definition: HarnessDefinition): { command: string; args: string[] } {
    return harnessAdapterCommand(definition);
  }

  /** Local launches build their environment in `harnessAdapterLaunch`, so the gateway place adds nothing here. */
  async launchEnv(): Promise<Readonly<Record<string, string>>> {
    return {};
  }

  /** Here the launch resolves the CLI itself (`launch.ts`), by its install or by name. */
  async findCli(_definition: HarnessDefinition): Promise<string | undefined> {
    return undefined;
  }

  forgetCli(_definition: HarnessDefinition, _error: unknown): boolean {
    return false;
  }

  /** The agent's home here is its workspace, which the start target makes and proves (`start-target.ts`). */
  async ensureAgentHome(): Promise<string> {
    throw notThroughPlace("Making an agent's home");
  }

  async writeHarnessFolder(): Promise<string> {
    throw notThroughPlace("Writing Arc's folder for a harness");
  }

  async removeHarnessEndpointFolder(): Promise<boolean> {
    throw notThroughPlace("Removing Arc's folder for a harness");
  }

  async removeAgentHomes(): Promise<string[]> {
    throw notThroughPlace("Removing an agent's harness homes");
  }

  /** None: the Vault's own launcher writes a session's key files here. */
  keyFileSink(): undefined {
    return undefined;
  }

  /** A harness runs here whenever its canon says it does: nothing about this place refuses it. */
  check(): PlaceVerdict {
    return { ok: true };
  }
}
