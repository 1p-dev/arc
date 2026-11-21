/**
 * What a harness session on a paired computer needs beyond one on this instance (plan `harness-agents`, decisions 10,
 * 11, 14, 16 and 17): the Sidekick transport to that computer, the check that it can run there with the agent's
 * reach, the agent's own folder there, Arc's MCP served inside the ACP connection, and the session's key files
 * written on that computer through its stream. `HarnessLiveSession` holds one for such a session.
 *
 * No key that opens Arc's tools goes to the computer: Arc's MCP is answered here, with the session's credential, for
 * a harness that takes an MCP server over ACP (Claude Code's adapter). A harness that cannot is given no Arc MCP
 * there, and its hand-over says so. The one key there is the session's endpoint key, for its model calls, which ends
 * with the session.
 */

import { randomUUID } from "node:crypto";
import { checkHarnessComputer, type HarnessComputerFacts } from "../../agents/harness-permissions/index.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { releaseRemoteHarnessKeyFiles } from "../../vault/harness-key-files-remote.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type { AcpRuntimeComputer, AcpRuntimeMcpServer } from "../runtime/types.js";
import { ARC_MCP_SERVER_NAME } from "./arc-mcp.js";
import type { HarnessConnection } from "./connection.js";
import { relayArcMcpMessage } from "./mcp-over-acp.js";
import { ensureRemoteAgentHome, REMOTE_AGENTS_FOLDER } from "./remote-home.js";
import { registerRemoteKeyFileSink, type RemoteKeyFileSink } from "./remote-key-files.js";
import { harnessSessionTag } from "./session-facts.js";
import type { AcpChannelKeyFiles, AcpTransport } from "./transport.js";

export type HarnessComputerDeps = {
  /** The Sidekick transport to a computer, by its node id (`transport-sidekick.ts`). */
  transport(nodeId: string): AcpTransport;
  /** What the gateway knows about the computer now (the node registry). */
  facts(nodeId: string): HarnessComputerFacts;
  /** The endpoint surfaces at this installation's public address, or none when it has none. */
  publicEndpoints(): Record<string, string> | undefined;
  ensureHome?: typeof ensureRemoteAgentHome;
  relay?: typeof relayArcMcpMessage;
};

/** The session the side belongs to. */
type SessionView = { sessionKey: string; definition: HarnessDefinition };

/** Where the session runs on the computer: the agent's folder, and where a shared adapter runs. */
export type ComputerPlace = { cwd: string; processCwd: string; reach: "folder" | "computer" };

export class HarnessComputerSide {
  private home: string | undefined;
  /** Its Arc MCP's id inside the connection: random, so another session of the same adapter cannot name it. */
  private readonly serverId = `player-one:${randomUUID()}`;
  private readonly keySink: RemoteKeyFileSink;
  private unserve: () => void = () => {};
  private readonly transportOf: AcpTransport;

  constructor(
    readonly computer: AcpRuntimeComputer,
    private readonly plan: SessionView,
    private readonly deps: HarnessComputerDeps,
    /** Opens the session's connection for a key written before the session opened, and answers its key verbs. */
    openForKeys: () => Promise<AcpChannelKeyFiles | null>,
  ) {
    this.transportOf = deps.transport(computer.nodeId);
    this.keySink = registerRemoteKeyFileSink({
      sessionKey: plan.sessionKey,
      recipient: resolveAgentIdFromSessionKey(plan.sessionKey),
      tag: harnessSessionTag(plan.sessionKey),
      open: openForKeys,
    });
  }

  get transport(): AcpTransport {
    return this.transportOf;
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
    const verdict = checkHarnessComputer({
      definition,
      computer: this.computer,
      facts: this.deps.facts(this.computer.nodeId),
      agentId: resolveAgentIdFromSessionKey(sessionKey),
    });
    if (!verdict.ok) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", verdict.error);
    }
    this.home ??= await (this.deps.ensureHome ?? ensureRemoteAgentHome)({
      transport: this.transportOf,
      agentId: resolveAgentIdFromSessionKey(sessionKey),
    });
    // `<home>/.player-one/agents/<id>` less `agents/<id>`: `.player-one`, which every agent's folder there is under.
    const processCwd = this.home.split("/").slice(0, -REMOTE_AGENTS_FOLDER.length).join("/") || "/";
    return { cwd: this.home, processCwd, reach: verdict.reach };
  }

  /** Arc's own MCP for the session there: served inside the connection, for a harness that takes it so. */
  mcpServers(): AcpRuntimeMcpServer[] {
    const { definition, sessionKey } = this.plan;
    if (!definition.mcp.arcMcp || !definition.mcp.overAcp || !readHarnessSessionMcpAccess(sessionKey)) {
      return [];
    }
    return [{ type: "acp", name: ARC_MCP_SERVER_NAME, serverId: this.serverId }];
  }

  /** The session's key files' paths on the computer, by their variables. */
  keyFileEnvironment(): Record<string, string> {
    return this.keySink.environment();
  }

  /** The session now runs on `connection`: its MCP is served there, its keys go through its stream. */
  attach(connection: HarnessConnection): void {
    this.unserve();
    const relay = this.deps.relay ?? relayArcMcpMessage;
    this.unserve = connection.serveMcp(this.serverId, (envelope) =>
      relay({ sessionKey: this.plan.sessionKey, envelope }),
    );
    this.keySink.use(connection.keyFiles ?? null);
  }

  /** The session left its connection (it ended, or the connection went). */
  detach(): void {
    this.unserve();
    this.unserve = () => {};
    this.keySink.use(null);
  }

  /** The session ended for good: its key files leave the computer, then its sink goes. Never throws. */
  async release(why: string): Promise<void> {
    await releaseRemoteHarnessKeyFiles(this.plan.sessionKey, why).catch(() => {});
    this.detach();
    this.keySink.release();
  }
}
