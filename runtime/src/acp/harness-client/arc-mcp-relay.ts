/**
 * The gateway's end of Arc's MCP bridge for one harness session (`arc-mcp-bridge-script.ts`): it reads the
 * newline-delimited JSON-RPC lines the bridge sends and answers each one as the session's own credential, inside the
 * gateway (`mcp-server/harness-session/in-process.ts`). It serves the gateway's own Unix socket on this installation
 * (`arc-mcp-relay-socket.ts`) and Sidekick's relay on a paired computer (`infra/node-process-stream-relay.ts`) alike,
 * through `RelayServer`; it never knows which.
 *
 * Nothing a line carries names the session: the relay was made for one session, and every line is answered as that
 * session, whatever it says. What serves a launch (its socket here, its stream there) is bound to the session's run
 * when the harness was started (`serverFor`), and its connections end at their next line once that run is over
 * (`credential.ts`, "One run of the harness"): a bridge of a harness process Arc has lost track of, connected before
 * or after, never acts under the credential of the process that replaced it, while a move, which keeps the run, goes
 * on. A line over the HTTP door's body cap ends its connection; more than
 * `ARC_MCP_RELAY_MAX_IN_FLIGHT` requests at once are refused one by one; a request the bridge cancels
 * (`notifications/cancelled`) is let go and never answered. Nothing a line carries is logged.
 *
 * Each connection is sent the greeting first: the session's catalogue (`arc-mcp-catalogue.ts`), prepared for the
 * credential the session holds now, or `{}` when there is none for it. An answer that changed the session's tool list
 * (a `tools_load`) is followed by `notifications/tools/list_changed`, and the catalogue is asked for again.
 */

import { createHash } from "node:crypto";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { RelayConnection, RelayConnectionHandler, RelayServer } from "../../infra/relay-connection.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { MCP_BUDGET } from "../../mcp-server/budget.js";
import { readHarnessSessionMcpAccess, readHarnessSessionRun } from "../../mcp-server/harness-session/credential.js";
import {
  answerHarnessSessionMcp,
  HARNESS_TOOLS_CHANGED_NOTICE,
  type HarnessMcpAnswer,
  readHarnessMcpMessage,
} from "../../mcp-server/harness-session/in-process.js";
import { ARC_MCP_ATTACHED_NOTIFICATION } from "./arc-mcp-bridge-script.js";
import { type ArcMcpCatalogue, fetchArcMcpCatalogue } from "./arc-mcp-catalogue.js";
import { answerServerDiscover, MCP_DISCOVER_METHOD } from "./arc-mcp-discover.js";

const log = createSubsystemLogger("arc-mcp-relay");

/** The longest line a bridge may send: the HTTP door's body cap. */
export const ARC_MCP_RELAY_MAX_LINE_BYTES = MCP_BUDGET.maxBodyBytes;
/** Requests one connection may have waiting at once. */
export const ARC_MCP_RELAY_MAX_IN_FLIGHT = 32;

/** The JSON-RPC errors the relay answers with itself. */
export const ARC_MCP_RELAY_ERROR = {
  invalidRequest: -32600,
  internal: -32603,
  /** The session holds no live credential now. */
  unavailable: -32002,
  /** Too many requests waiting on this connection. */
  busy: -32003,
} as const;

export type ArcMcpRelayDeps = {
  answer?: typeof answerHarnessSessionMcp;
  catalogue?: (sessionKey: string) => Promise<ArcMcpCatalogue | undefined>;
  /** The session's credential now, for the catalogue's key; the registry's unless a test gives its own. */
  token?: (sessionKey: string) => string | undefined;
  /** The session's run now (`credential.ts`), through a revoke that left it standing; the registry's unless a test gives its own. */
  run?: (sessionKey: string) => string | undefined;
  /** Whether an unattached bridge close should log a warning (only for harnesses declaring `mcp.attachesAtOpen`). */
  warnUnattachedClose?: boolean;
};

type Fields = Record<string, unknown>;

function hashOf(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

function line(message: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
}

function idOf(value: unknown): string | number | undefined {
  const id = (value as Fields | undefined)?.id;
  return typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id)) ? id : undefined;
}

function keyOf(id: string | number): string {
  return `${typeof id}:${id}`;
}

export class ArcMcpRelay {
  /** The catalogue, with the hash of the credential it was asked with: served beside that credential only. */
  private prepared: { tokenHash: string; catalogue: ArcMcpCatalogue | undefined } | undefined;
  private readonly open = new Set<(byRelay?: boolean) => void>();
  /** Connections on the current run whose bridge has listed tools (locally from catalogue or upstream). */
  private readonly attached = new Set<() => void>();
  private readonly attachWaiters = new Set<() => void>();
  private warnUnattachedClose: boolean;

  constructor(
    readonly sessionKey: string,
    private readonly deps: ArcMcpRelayDeps = {},
  ) {
    this.warnUnattachedClose = deps.warnUnattachedClose === true;
  }

  /** Enables or disables the unattached-close warning (set from the harness definition's `mcp.attachesAtOpen`). */
  setWarnUnattachedClose(warn: boolean): void {
    this.warnUnattachedClose = warn;
  }

  private token(): string | undefined {
    return (this.deps.token ?? ((key: string) => readHarnessSessionMcpAccess(key)?.token))(this.sessionKey); // secret-scan-ok: read, never sent
  }

  /** The session's run now, through a revoke that left it standing; undefined once it has ended. */
  run(): string | undefined {
    return (this.deps.run ?? readHarnessSessionRun)(this.sessionKey);
  }

  /**
   * Asks for the session's catalogue for the credential it holds now, once per credential, or `again` when its tool
   * list changed. Never throws.
   */
  async prepare(options: { again?: boolean } = {}): Promise<void> {
    const token = this.token(); // secret-scan-ok: the session's credential, read to key the catalogue, never sent
    if (!token) {
      return;
    }
    const tokenHash = hashOf(token);
    if (this.prepared?.tokenHash === tokenHash && !options.again) {
      return;
    }
    const catalogue = await (this.deps.catalogue ?? ((key: string) => fetchArcMcpCatalogue(key)))(
      this.sessionKey,
    ).catch(() => undefined);
    // Never cache an undefined catalogue: a transient fetch failure must not pin the greeting to `{}` for the
    // credential's life. If a refresh after `tools_load` fails, drop any stale cached catalogue so the bridge relays.
    if (catalogue) {
      this.prepared = { tokenHash, catalogue };
    } else if (options.again && this.prepared?.tokenHash === tokenHash) {
      this.prepared = undefined;
    }
  }

  /** The first line each connection is sent: the catalogue for the credential the session holds now, or `{}`. */
  greeting(): Buffer {
    const token = this.token(); // secret-scan-ok: the session's credential, read to key the catalogue, never sent
    const prepared = this.prepared;
    return token && prepared?.catalogue && prepared.tokenHash === hashOf(token) ? line(prepared.catalogue) : line({});
  }

  /** O(1) check: whether at least one live bridge connection for this session has completed tool listing. */
  hasAttachedConnection(): boolean {
    return this.attached.size > 0;
  }

  /**
   * Waits up to `timeoutMs` for a live bridge connection to finish tool listing; resolves immediately when already
   * attached, so a healthy turn pays no wait.
   */
  async waitForAttached(timeoutMs: number): Promise<boolean> {
    if (this.attached.size > 0) {
      return true;
    }
    if (timeoutMs <= 0) {
      return false;
    }
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      let pollDrain: NodeJS.Immediate | undefined;
      const finish = (value: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (pollDrain) {
          clearImmediate(pollDrain);
        }
        this.attachWaiters.delete(wake);
        resolve(value);
      };
      const wake = () => finish(true);
      // Let one I/O poll phase run after the timer fires so a buffered attach line that arrived during an event-loop
      // stall is read before declaring a miss.
      const timer = setTimeout(() => {
        pollDrain = setImmediate(() => finish(this.attached.size > 0));
      }, timeoutMs);
      this.attachWaiters.add(wake);
    });
  }

  /** Ends every connection it serves; their waiting requests are let go. */
  closeAll(): void {
    // A Set's iteration takes an entry deleted under it in its stride: each `end` removes itself.
    for (const end of this.open) {
      end(true);
    }
    this.attached.clear();
  }

  /**
   * What serves one launch's connections: bound to `run`, the session's run when the harness was started
   * (`arc-mcp.ts`), however late a connection first speaks. None, or another run later, ends each at its next line.
   */
  serverFor(run: string | undefined): RelayServer {
    return (connection) => this.connect(connection, run);
  }

  private connect(connection: RelayConnection, openedUnder: string | undefined): RelayConnectionHandler {
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let closed = false;
    let wasAttached = false;
    const waiting = new Map<string, AbortController>();
    let writes = Promise.resolve();

    const runIsOver = () => openedUnder === undefined || this.run() !== openedUnder;

    const end = (byRelay = false) => {
      if (closed) {
        return;
      }
      closed = true;
      this.open.delete(end);
      this.attached.delete(end);
      if (this.warnUnattachedClose && !wasAttached && !byRelay && !runIsOver()) {
        log.warn(`evt=arc-mcp-relay-closed-unattached session=${this.sessionKey}`);
      }
      for (const controller of waiting.values()) {
        controller.abort();
      }
      waiting.clear();
      connection.close();
    };
    this.open.add(end);

    const markAttached = () => {
      if (closed || wasAttached || runIsOver()) {
        return;
      }
      wasAttached = true;
      this.attached.add(end);
      for (const wake of this.attachWaiters) {
        wake();
      }
      this.attachWaiters.clear();
    };

    const send = (message: unknown) => {
      if (closed) {
        return;
      }
      const bytes = line(message);
      writes = writes.then(() => connection.write(bytes)).catch(() => end(true));
    };

    const refuse = (id: string | number | undefined, code: number, message: string) => {
      if (id !== undefined) {
        send({ jsonrpc: "2.0", id, error: { code, message } });
      }
    };

    const take = (text: string) => {
      if (!text.trim()) {
        return;
      }
      if (runIsOver()) {
        log.info(`evt=arc-mcp-relay-run-over session=${this.sessionKey}`);
        end(true);
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      const message = readHarnessMcpMessage(parsed);
      if (!message) {
        refuse(idOf(parsed), ARC_MCP_RELAY_ERROR.invalidRequest, "Not a JSON-RPC request Arc's MCP takes.");
        return;
      }
      const id = "id" in message ? message.id : undefined;
      if (id === undefined) {
        const notification = message as { method: string; params?: Fields };
        if (notification.method === ARC_MCP_ATTACHED_NOTIFICATION) {
          markAttached();
          return;
        }
        if (notification.method === "notifications/cancelled") {
          const cancelled = idOf({ id: notification.params?.requestId });
          if (cancelled !== undefined) {
            waiting.get(keyOf(cancelled))?.abort();
            waiting.delete(keyOf(cancelled));
          }
        }
        // The gateway's server is stateless: no other notification changes anything there.
        return;
      }
      if (waiting.size >= ARC_MCP_RELAY_MAX_IN_FLIGHT) {
        refuse(id, ARC_MCP_RELAY_ERROR.busy, `More than ${ARC_MCP_RELAY_MAX_IN_FLIGHT} requests are waiting.`);
        return;
      }
      const controller = new AbortController();
      const key = keyOf(id);
      waiting.set(key, controller);
      const ask = (request: JSONRPCMessage) =>
        (this.deps.answer ?? answerHarnessSessionMcp)({
          sessionKey: this.sessionKey,
          message: request,
          signal: controller.signal,
          // Checked again at the door, so a run that ends while this line waits is never answered under the next one.
          ...(openedUnder ? { harnessRun: openedUnder } : {}),
        });
      const isToolsList = "method" in message && message.method === "tools/list";
      void ("method" in message && message.method === MCP_DISCOVER_METHOD ? discover(id, ask) : ask(message))
        .then((answer) => {
          if (controller.signal.aborted) {
            return;
          }
          if (answer.kind === "none" && runIsOver()) {
            log.info(`evt=arc-mcp-relay-run-over session=${this.sessionKey}`);
            end(true);
          } else if (answer.kind === "none") {
            refuse(id, ARC_MCP_RELAY_ERROR.unavailable, "This session has no Player One MCP now.");
          } else {
            if (isToolsList && answer.message && !("error" in answer.message)) {
              markAttached();
            }
            if (answer.message) {
              send(answer.message);
            }
            if (answer.toolsChanged) {
              // A harness that listens re-lists and calls a loaded tool directly; the greeting a later connection is
              // sent lists it too.
              send(HARNESS_TOOLS_CHANGED_NOTICE);
              void this.prepare({ again: true });
            }
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            refuse(id, ARC_MCP_RELAY_ERROR.internal, "Player One's MCP failed to answer.");
          }
        })
        .finally(() => {
          if (waiting.get(key) === controller) {
            waiting.delete(key);
          }
        });
    };

    return {
      onData: (data) => {
        if (closed) {
          return;
        }
        let chunk = Buffer.from(data);
        for (let at = chunk.indexOf(0x0a); at !== -1; at = chunk.indexOf(0x0a)) {
          const whole = Buffer.concat([...pending, chunk.subarray(0, at)]);
          pending = [];
          pendingBytes = 0;
          chunk = chunk.subarray(at + 1);
          if (whole.byteLength > ARC_MCP_RELAY_MAX_LINE_BYTES) {
            log.warn(`evt=arc-mcp-relay-line-too-long session=${this.sessionKey} bytes=${whole.byteLength}`);
            end(true);
            return;
          }
          take(whole.toString("utf8"));
          if (closed) {
            return;
          }
        }
        pendingBytes += chunk.byteLength;
        if (pendingBytes > ARC_MCP_RELAY_MAX_LINE_BYTES) {
          log.warn(`evt=arc-mcp-relay-line-too-long session=${this.sessionKey} bytes=${pendingBytes}`);
          end(true);
          return;
        }
        if (chunk.byteLength > 0) {
          pending.push(chunk);
        }
      },
      onClosed: () => end(false),
    };
  }
}

/**
 * Answers `server/discover` as the MCP-over-ACP route does (`arc-mcp-discover.ts`), from the gateway's `initialize`
 * asked through `ask`: none when the session has no Arc MCP now, as for any other request.
 */
async function discover(
  id: string | number,
  ask: (request: JSONRPCMessage) => Promise<HarnessMcpAnswer>,
): Promise<HarnessMcpAnswer> {
  let none: HarnessMcpAnswer | undefined;
  const outcome = await answerServerDiscover(async (request) => {
    const message = readHarnessMcpMessage(request);
    if (!message) {
      throw new Error("not an MCP request");
    }
    const answer = await ask(message);
    if (answer.kind === "none") {
      none = answer;
      return undefined;
    }
    if (!answer.message) {
      throw new Error("Player One's MCP gave no answer");
    }
    return answer.message as Fields;
  });
  if (none || !outcome) {
    return none ?? { kind: "none" };
  }
  return { kind: "answer", message: { jsonrpc: "2.0", id, ...outcome } as JSONRPCMessage };
}
