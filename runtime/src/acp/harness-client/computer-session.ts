/**
 * What a harness session on a paired computer needs beyond one on this instance (plan `harness-agents`, decisions 10,
 * 11, 14, 16 and 17): the Sidekick transport to that computer, the check that it can run there with the agent's
 * reach, the agent's own folder there, Arc's MCP served inside the ACP connection, and the session's key files
 * written on that computer through its stream. `HarnessLiveSession` holds one for such a session.
 *
 * No key that opens Arc's tools goes to the computer: Arc's MCP reaches a harness there inside its ACP connection
 * (`arc-mcp-over-acp.ts`, Claude Code's adapter) or through its stream's relay socket, which Arc's bridge there
 * connects to (`arc-mcp.ts`). The one key there is the session's endpoint key, for its model calls, which ends with
 * the session. Files of Arc's a harness reads there are written into Arc's own folder on that computer
 * (`remote-folder.ts`).
 */

import type { HarnessComputerFacts } from "../../agents/harness-permissions/index.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { ownSignInStoreEnv } from "../../gateway/harness-pool/machine-sign-in-probe.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { releaseRemoteHarnessKeyFiles } from "../../vault/harness-key-files-remote.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type { AcpRuntimeComputer } from "../runtime/types.js";
import type { HarnessConnection } from "./connection.js";
import { type SidekickPlace, sidekickPlace } from "./place/sidekick-place.js";
import { signInHomeEnv, signInHomeWindowsRefusal } from "./place/sign-in-home-env.js";
import type { PlaceVerdict } from "./place/types.js";
import { REMOTE_HARNESSES_FOLDER, type writeRemoteHarnessFolder } from "./remote-folder.js";
import { type ensureRemoteAgentHome, REMOTE_AGENTS_FOLDER } from "./remote-home.js";
import type { RemoteKeyFileSink } from "./remote-key-files.js";
import { harnessSessionTag, REMOTE_ENDPOINT_FOLDER } from "./session-facts.js";
import type { AcpChannelKeyFiles, AcpLaunchKey, AcpTransport } from "./transport.js";

export type HarnessComputerDeps = {
  /** The Sidekick transport to a computer, by its node id (`transport-sidekick.ts`). */
  transport(nodeId: string): AcpTransport;
  /** What the gateway knows about the computer now (the node registry). */
  facts(nodeId: string): HarnessComputerFacts;
  /**
   * Event-driven bounded wait for `nodeId` to register a live Sidekick connection (backed by `NodeRegistry.waitForNode`).
   * Optional so unit tests that stub `facts` only need no change.
   */
  waitForConnected?: (nodeId: string, opts: { timeoutMs: number; signal?: AbortSignal }) => Promise<boolean>;
  /** The endpoint surfaces at this installation's public address, or none when it has none. */
  publicEndpoints(): Record<string, string> | undefined;
  ensureHome?: typeof ensureRemoteAgentHome;
  writeFolder?: typeof writeRemoteHarnessFolder;
  removeFolder?: (params: { harness: string; folder: string }) => Promise<boolean>;
  launchEnv?: () => Promise<Readonly<Record<string, string>>>;
  /** Tests give their own; production asks the Machines tab's probe. */
  signInStoreEnv?: typeof ownSignInStoreEnv;
};

/** The session the side belongs to. */
type SessionView = { sessionKey: string; definition: HarnessDefinition };

/**
 * Where the session runs on the computer: the agent's folder, where a shared adapter runs, and the folder that holds
 * Arc's folders for harnesses there (`remote-folder.ts`).
 */
export type ComputerPlace = {
  cwd: string;
  processCwd: string;
  harnessesRoot: string;
  reach: "folder" | "computer";
};

export class HarnessComputerSide {
  private home: string | undefined;
  private storeEnv: Readonly<Record<string, string>> | undefined;
  private readonly keySink: RemoteKeyFileSink;
  /** The connection currently feeding `keySink`, so detaching a stale one never clobbers a newer stream. */
  private attached: HarnessConnection | undefined;
  /** The computer as a place (`place/`): its transport and Arc's helpers there. */
  readonly where: SidekickPlace;

  constructor(
    readonly computer: AcpRuntimeComputer,
    private readonly plan: SessionView,
    private readonly deps: HarnessComputerDeps,
    /** Opens the session's connection for a key written before the session opened, and answers its key verbs. */
    openForKeys: () => Promise<AcpChannelKeyFiles | null>,
    /** Opens the session's connection with pre-spawn keys when the computer advertises `sidekick.process:open-keys`. */
    openWithKeys?: (
      keys: readonly AcpLaunchKey[],
    ) => Promise<{ openKeyPaths?: Readonly<Record<string, string>> } | null>,
  ) {
    this.where = sidekickPlace({ name: computer.name, nodeId: computer.nodeId }, deps);
    this.keySink = this.where.keyFileSink({
      sessionKey: plan.sessionKey,
      recipient: resolveAgentIdFromSessionKey(plan.sessionKey),
      tag: harnessSessionTag(plan.sessionKey),
      open: openForKeys,
      ...(openWithKeys ? { openWithKeys } : {}),
      supportsOpenKeys: () => this.supportsOpenKeys(),
    });
  }

  /** Whether this computer's Sidekick advertises `sidekick.process:open-keys` right now. */
  supportsOpenKeys(): boolean {
    return this.deps.facts(this.computer.nodeId).openKeys === true;
  }

  /** The computer's current Sidekick connection id, used to detect transient reconnects that swept key files. */
  connectionId(): string | undefined {
    return this.deps.facts(this.computer.nodeId).connection;
  }

  /** Whether the current stream received its key files in its launch environment via `sidekick.process:open-keys`. */
  keysDeliveredInEnv(): boolean {
    return this.keySink.deliveredInEnv();
  }

  get transport(): AcpTransport {
    return this.where.transport;
  }

  /** The agent's folder on the computer, once the session has first opened there. */
  get folder(): string | undefined {
    return this.home;
  }

  /** The pool key's machine and reach parts. */
  poolKeyPart(reach: string): string {
    return `computer:${this.computer.nodeId}|${reach}`;
  }

  /** Checks that the session can run there with its reach, and finds (and makes, the first time) its folder. */
  async place(): Promise<ComputerPlace> {
    const { definition, sessionKey } = this.plan;
    const verdict: PlaceVerdict = this.where.check(definition, {
      agentId: resolveAgentIdFromSessionKey(sessionKey),
      reach: this.computer.reach,
      ...(this.computer.ordinaryAgent ? { ordinaryAgent: true } : {}),
    });
    if (!verdict.ok) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", verdict.error);
    }
    if (!verdict.reach) {
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        `The computer check for ${this.computer.name} returned no reach, so ${definition.displayName} was not started there.`,
      );
    }
    // Before the first helper runs there: finding the folders below already starts processes on the computer.
    this.refuseSignInHomeOnWindows();
    this.home ??= await this.where.ensureAgentHome(resolveAgentIdFromSessionKey(sessionKey));
    // `<root>/.player-one/agents/<id>` less `agents/<id>`: the `.player-one` this agent's folder is under.
    const processCwd = this.where.paths.join(this.home, ...REMOTE_AGENTS_FOLDER.map(() => ".."));
    // Arc's own small files stay in the account's home, where a Windows agent's folder may not be (`remote-home.ts`).
    const harnessesRoot =
      this.where.facts.os === "windows"
        ? this.where.paths.join(await this.where.home(), ...REMOTE_HARNESSES_FOLDER)
        : this.where.paths.join(processCwd, REMOTE_HARNESSES_FOLDER[REMOTE_HARNESSES_FOLDER.length - 1]);
    return { cwd: this.home, processCwd, harnessesRoot, reach: verdict.reach };
  }

  /**
   * The harness's adapter command and arguments on this computer, resolved through its place (with `findCli`
   * substituting the absolute CLI path where the place finds one).
   */
  async adapterCommand(): Promise<{ command: string; args: string[] }> {
    const base = this.where.adapterCommand(this.plan.definition);
    const cli = await this.where.findCli(this.plan.definition);
    return cli ? { ...base, command: cli } : base;
  }

  /** Computer-side environment variables to merge into the adapter launch (e.g. PATH with ~/.local/bin on POSIX). */
  async launchEnv(): Promise<Readonly<Record<string, string>>> {
    return await this.where.launchEnv();
  }

  /**
   * The environment of the agent's sign-in home there (`AcpRuntimeComputer.home`), or none when it runs in the
   * account's own home. Refused on Windows, as `place` does before anything starts.
   */
  async signInHomeEnv(): Promise<Record<string, string> | undefined> {
    const home = this.computer.home;
    if (!home) {
      return undefined;
    }
    this.refuseSignInHomeOnWindows();
    return signInHomeEnv({ accountHome: await this.where.home(), home }, this.where.paths);
  }

  /** Throws when the agent has a sign-in home and the computer runs Windows, where one is not supported. */
  private refuseSignInHomeOnWindows(): void {
    const home = this.computer.home;
    if (home && this.where.facts.os === "windows") {
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        signInHomeWindowsRefusal({
          displayName: this.plan.definition.displayName,
          computerName: this.computer.name,
          home,
        }),
      );
    }
  }

  /**
   * The environment that starts the session on the coders' own sign-in store there (`ownSignInStoreEnv`), or none when
   * that store holds no sign-in or the harness needs none. Once found it is kept while this session is held, so a
   * sign-in that lapses there does not move a running session to another account.
   */
  async signInStoreEnv(): Promise<Readonly<Record<string, string>> | undefined> {
    this.storeEnv ??= await (this.deps.signInStoreEnv ?? ownSignInStoreEnv)({
      definition: this.plan.definition,
      machineName: this.computer.name,
      nodeId: this.computer.nodeId,
      platform: this.where.facts.os,
    });
    return this.storeEnv;
  }

  /**
   * The harness's CLI on the computer by absolute path, for a harness Arc finds there (`computer-cli.ts`); none for
   * every other harness, which the computer resolves by name.
   */
  async cliPath(): Promise<string | undefined> {
    return await this.where.findCli(this.plan.definition);
  }

  /**
   * After a launch failed: when the computer could not start the CLI by the path found, that path is forgotten so the
   * next launch looks again; answers whether it was.
   */
  forgetCliAfter(error: unknown): boolean {
    return this.where.forgetCli(this.plan.definition, error);
  }

  /**
   * Writes the harness's settings for Arc's endpoint into its settings home there, which must be where its
   * environment names (`expected`): a home whose real path differs would leave it reading none.
   */
  async writeEndpointFolder(params: {
    harness: string;
    part: string | undefined;
    files: Record<string, string>;
    expected: string;
  }): Promise<void> {
    const written = await this.where.writeHarnessFolder({
      harness: params.harness,
      folder: [REMOTE_ENDPOINT_FOLDER, ...(params.part ? [params.part] : [])].join("/"),
      files: params.files,
    });
    if (written !== params.expected) {
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        `Arc's settings for ${this.plan.definition.displayName} landed in another folder on ${this.computer.name} than the one it was told, so it was not started there.`,
      );
    }
  }

  /** Deletes a per-session settings folder under Arc's endpoint root on the paired computer. */
  async removeEndpointFolder(params: { harness: string; part: string }): Promise<boolean> {
    return await this.where.removeHarnessEndpointFolder({ harness: params.harness, folder: params.part });
  }

  /** The session's key files' paths on the computer, by their variables. */
  keyFileEnvironment(): Record<string, string> {
    return this.keySink.environment();
  }

  /** Whether a remote key-file write is currently in flight for this session. */
  get writingKeyFiles(): boolean {
    return this.keySink.writing();
  }

  /** The session now runs on `connection`: its keys go through its stream. */
  attach(connection: HarnessConnection): void {
    this.attached = connection;
    this.keySink.use(connection.keyFiles ?? null);
  }

  /** The session left its connection (it ended, or the connection went). */
  detach(connection?: HarnessConnection): void {
    if (connection && this.attached && this.attached !== connection) {
      return;
    }
    this.attached = undefined;
    this.keySink.use(null);
  }

  /**
   * The stream holding this session's key files ended (reclaim, idle release, adapter crash, or stop of an
   * own-process adapter): forget its files and re-register with the Vault so the next turn writes them anew on the
   * new stream. Ignores a stale connection when a newer one is already attached.
   */
  streamEnded(connection?: HarnessConnection): boolean {
    if (connection && this.attached && this.attached !== connection) {
      return false;
    }
    this.attached = undefined;
    this.keySink.invalidate();
    return true;
  }

  /** The session ended for good: its key files leave the computer, then its sink goes. Never throws. */
  async release(why: string): Promise<void> {
    await releaseRemoteHarnessKeyFiles(this.plan.sessionKey, why).catch(() => {});
    this.detach();
    this.keySink.release();
  }
}
