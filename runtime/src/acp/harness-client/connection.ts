/**
 * One live ACP connection to a harness's adapter: the channel a transport opened, a JSON-RPC peer on it (`rpc-peer.ts`), the
 * `initialize` answer and the adapter's capabilities, and the sessions listening on it. Long-lived: it serves turn
 * after turn, and, for a harness whose adapter holds many sessions (`acp.process: "shared"`), session after session.
 *
 * The connection routes what the adapter sends to the session it names: each `session/update` to that session's
 * listener, each approval prompt to that session's permission rule (`permissions.ts`), and each `mcp/message` to the
 * MCP server a session serves over it by its server id (`mcp-over-acp.ts`), an id only this connection knows. It
 * serves no files and no terminals (the client capabilities say so): a harness uses its own tools, as it does under
 * every other client.
 *
 * What the adapter sends is read leniently, as plain objects (`rpc-peer.ts` says why): an adapter on a newer ACP SDK
 * sends fields and update kinds this SDK has no schema for, and a strict parse would refuse an approval prompt
 * (failing the harness's tool call) or drop a turn's text.
 */

import { ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import {
  type ApprovalRefusal,
  decideHarnessPermission,
  type PermissionOptionView,
} from "../../agents/harness-permissions/index.js";
import { withTimeout } from "../../infra/timeout.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { VERSION } from "../../version.js";
import {
  MCP_BINDING_ERROR,
  MCP_OVER_ACP_METHOD,
  type McpEnvelope,
  type McpOutcome,
  readMcpEnvelope,
} from "./mcp-over-acp.js";
import { AcpRpcPeer, methodNotFound } from "./rpc-peer.js";
import type { AcpChannel, AcpChannelKeyFiles, AcpLaunch, AcpTransport } from "./transport.js";

const log = createSubsystemLogger("harness-client");

/** How long an adapter may take to answer `initialize`: its first start may fetch it through npx. */
const INITIALIZE_TIMEOUT_MS = 180_000;

type Fields = Record<string, unknown>;

/** What a session hears from its connection. */
export type SessionListener = {
  /** The session is read-only: its approval prompts for edits, commands and mode switches are refused. */
  readOnly: boolean;
  /** A session held to its folder on a paired computer: what it may change; its other prompts are refused. */
  folders?: readonly string[];
  update(update: unknown): void;
  /** The connection ended under the session (its process exited or the link dropped). */
  lost(reason: string): void;
  /** Arc refused one of the session's approval prompts (`approvals.ts`); its lead is told (A-1125-27). */
  refused?(refusal: RefusedPermission): void;
};

/** A refused approval prompt: the call as the harness named it, and why Arc refused it. */
export type RefusedPermission = {
  toolCallId?: string;
  title?: string;
  kind?: string;
  reason: ApprovalRefusal;
};

function permissionOptions(value: unknown): PermissionOptionView[] {
  return (Array.isArray(value) ? value : []).flatMap((option: unknown) => {
    const fields = typeof option === "object" && option !== null ? (option as Fields) : {};
    return typeof fields.optionId === "string" && typeof fields.kind === "string"
      ? [{ optionId: fields.optionId, kind: fields.kind }]
      : [];
  });
}

/** The paths a tool call names (ACP `toolCall.locations`); one that is no path reads as "", which no folder holds. */
function toolLocations(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).map((location: unknown) => {
    const fields = typeof location === "object" && location !== null ? (location as Fields) : {};
    return typeof fields.path === "string" ? fields.path : "";
  });
}

/** ACP's JSON-RPC code for a resource the agent does not hold: a session it no longer has (`RequestError.resourceNotFound`). */
export const ACP_RESOURCE_NOT_FOUND = -32002;

/** Whether the adapter answered that it holds no such session, by the answer's code. */
export function isSessionGoneError(error: unknown): boolean {
  return error instanceof HarnessRequestError && error.rpcCode === ACP_RESOURCE_NOT_FOUND;
}

/** A request the adapter refused or never answered: its JSON-RPC code and data, and the stderr tail when it ended. */
export class HarnessRequestError extends Error {
  readonly stderr?: string;
  readonly rpcCode?: number;
  readonly rpcData?: unknown;
  constructor(message: string, details: { cause: unknown; stderr?: string; rpcCode?: number; rpcData?: unknown }) {
    super(message, { cause: details.cause });
    this.name = "HarnessRequestError";
    this.stderr = details.stderr;
    this.rpcCode = details.rpcCode;
    this.rpcData = details.rpcData;
  }
}

/** An MCP server a session serves over the connection: its answer to one `mcp/message`. */
export type McpOverAcpServer = (envelope: McpEnvelope) => Promise<McpOutcome>;

export class HarnessConnection {
  private readonly listeners = new Map<string, SessionListener>();
  private readonly mcpServers = new Map<string, McpOverAcpServer>();
  private ended: string | undefined;
  private peer!: AcpRpcPeer;
  /** The adapter's `initialize` answer: its capabilities, its auth methods and its own name and version. */
  initialize: Fields = {};

  private constructor(
    private readonly channel: AcpChannel,
    /** What the connection is for, in logs: the harness and the pool key's kind, never a value. */
    readonly label: string,
    /** What the client says it can do beyond files and terminals, which it never serves (`client-capabilities.ts`). */
    private readonly extraCapabilities: Fields = {},
  ) {}

  /** Starts the adapter over `transport` and initializes it; on any failure the adapter is stopped again. */
  static async open(params: {
    transport: AcpTransport;
    launch: AcpLaunch;
    label: string;
    clientCapabilities?: Fields;
  }): Promise<HarnessConnection> {
    const channel = await params.transport.open(params.launch);
    const connection = new HarnessConnection(channel, params.label, params.clientCapabilities);
    try {
      await connection.start();
      return connection;
    } catch (error) {
      await channel.stop().catch(() => {});
      throw connection.explain(error, "initialize");
    }
  }

  private async start(): Promise<void> {
    this.peer = new AcpRpcPeer(ndJsonStream(this.channel.stdin, this.channel.stdout), {
      notification: (method, params) => {
        if (method === "session/update") {
          this.listeners.get(typeof params.sessionId === "string" ? params.sessionId : "")?.update(params.update);
        }
      },
      request: (method, params) => {
        if (method === "session/request_permission") {
          return this.answerPermission(params);
        }
        if (method === MCP_OVER_ACP_METHOD) {
          return this.answerMcp(params);
        }
        throw methodNotFound(method);
      },
    });
    void this.channel.exited.then((code) => this.end(`the adapter exited (code ${code ?? "none"})`));
    void this.peer.closed.then(() => this.end("the ACP connection closed"));
    this.initialize = await withTimeout(
      () =>
        this.request<Fields>("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            ...this.extraCapabilities,
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "arc", version: VERSION },
        }),
      { timeoutMs: INITIALIZE_TIMEOUT_MS, label: `${this.label} initialize` },
    );
  }

  private answerPermission(params: Fields): unknown {
    const listener = this.listeners.get(typeof params.sessionId === "string" ? params.sessionId : "");
    const toolCall = typeof params.toolCall === "object" && params.toolCall !== null ? (params.toolCall as Fields) : {};
    const decision = decideHarnessPermission({
      options: permissionOptions(params.options),
      toolKind: typeof toolCall.kind === "string" ? toolCall.kind : undefined,
      // A prompt for a session nobody listens to any more is refused.
      readOnly: listener?.readOnly ?? true,
      ...(listener?.folders ? { folders: listener.folders } : {}),
      locations: toolLocations(toolCall.locations),
    });
    if (!decision.allowed) {
      const refused: RefusedPermission = {
        ...(typeof toolCall.toolCallId === "string" ? { toolCallId: toolCall.toolCallId } : {}),
        ...(typeof toolCall.title === "string" ? { title: toolCall.title } : {}),
        ...(typeof toolCall.kind === "string" ? { kind: toolCall.kind } : {}),
        reason: decision.refusal,
      };
      log.info(
        `evt=harness-permission-refused label=${this.label} kind=${refused.kind ?? "none"} reason=${refused.reason} ` +
          `listening=${listener ? "yes" : "no"}`,
      );
      listener?.refused?.(refused);
    }
    return {
      outcome:
        decision.outcome === "selected"
          ? { outcome: "selected", optionId: decision.optionId }
          : { outcome: "cancelled" },
    };
  }

  private async answerMcp(params: Fields): Promise<McpOutcome> {
    const envelope = readMcpEnvelope(params);
    const server = this.mcpServers.get(envelope.serverId);
    if (!server) {
      throw new RequestError(MCP_BINDING_ERROR.serverUnavailable, "MCP server registration unavailable");
    }
    return await server(envelope);
  }

  /** Serves `server` as `serverId` over this connection; the returned function stops serving it. */
  serveMcp(serverId: string, server: McpOverAcpServer): () => void {
    this.mcpServers.set(serverId, server);
    return () => {
      if (this.mcpServers.get(serverId) === server) {
        this.mcpServers.delete(serverId);
      }
    };
  }

  /** The key-file verbs of the stream the adapter runs on, on a paired computer; none on this instance. */
  get keyFiles(): AcpChannelKeyFiles | undefined {
    return this.channel.keyFiles;
  }

  /** The relay socket's path on the process's machine, when its launch asked for one (`AcpLaunch.relay`). */
  get relayPath(): string | undefined {
    return this.channel.relayPath;
  }

  /** The adapter's `agentCapabilities`, as it stated them. */
  get capabilities(): Fields {
    const capabilities = this.initialize.agentCapabilities;
    return typeof capabilities === "object" && capabilities !== null ? (capabilities as Fields) : {};
  }

  /** Whether the adapter advertises a session capability (`sessionCapabilities.<name>`). */
  hasSessionCapability(name: string): boolean {
    const sessionCapabilities = this.capabilities.sessionCapabilities;
    return (
      typeof sessionCapabilities === "object" &&
      sessionCapabilities !== null &&
      (sessionCapabilities as Fields)[name] !== undefined &&
      (sessionCapabilities as Fields)[name] !== null
    );
  }

  get alive(): boolean {
    return this.ended === undefined;
  }

  /** How many sessions listen on it. */
  get sessionCount(): number {
    return this.listeners.size;
  }

  /** Whether a session listens on it now, under `sessionId`. */
  listensOn(sessionId: string): boolean {
    return this.listeners.has(sessionId);
  }

  listen(sessionId: string, listener: SessionListener): () => void {
    this.listeners.set(sessionId, listener);
    return () => {
      if (this.listeners.get(sessionId) === listener) {
        this.listeners.delete(sessionId);
      }
    };
  }

  /** Sends a request and waits for its answer; a failure names the harness and, when the adapter has gone, why. */
  async request<T>(method: string, params: unknown): Promise<T> {
    if (this.ended) {
      throw new Error(`${this.label}: ${this.ended}`);
    }
    try {
      return await this.peer.request<T>(method, params);
    } catch (error) {
      throw this.explain(error, method);
    }
  }

  async notify(method: string, params: unknown): Promise<void> {
    if (!this.ended) {
      await this.peer.notify(method, params).catch(() => {});
    }
  }

  /** Ends the processes under the adapter that carry this tag: one session's own (`session-processes.ts`). */
  async stopTagged(tag: { name: string; value: string }): Promise<number> {
    return (await this.channel.stopTagged?.(tag)) ?? 0;
  }

  /** Whether a process is one of a session's own under the adapter (`session-processes.ts`); false where none is seen. */
  ownsProcess(params: Parameters<NonNullable<AcpChannel["ownsProcess"]>>[0]): boolean {
    return this.channel.ownsProcess?.(params) ?? false;
  }

  /** Ends the adapter and everything it started. */
  async stop(): Promise<void> {
    this.end("stopped");
    await this.channel.stop();
  }

  private end(reason: string): void {
    if (this.ended) {
      return;
    }
    this.ended = reason;
    this.peer?.close(reason);
    if (reason !== "stopped") {
      log.info(`evt=harness-connection-ended harness=${this.label} why=${JSON.stringify(reason)}`);
    }
    for (const listener of this.listeners.values()) {
      listener.lost(reason);
    }
    this.listeners.clear();
    this.mcpServers.clear();
  }

  /** The failure in words, with the adapter's stderr tail when it ended, for the caller to classify. */
  private explain(error: unknown, during: string): Error {
    const message = error instanceof Error ? error.message : String(error);
    const stderr = this.ended ? this.channel.stderrTail?.().trim() : undefined;
    const rpc = typeof error === "object" && error !== null ? (error as { code?: unknown; data?: unknown }) : {};
    return new HarnessRequestError(`${this.label} ${during} failed: ${message}`, {
      cause: error,
      ...(stderr ? { stderr } : {}),
      ...(typeof rpc.code === "number" ? { rpcCode: rpc.code } : {}),
      ...(rpc.data !== undefined ? { rpcData: rpc.data } : {}),
    });
  }
}
