/**
 * The Unix socket Arc's MCP bridge connects to for a harness session on this installation
 * (`arc-mcp-bridge-script.ts`): one per session, in a temp folder only the gateway's user can enter, served by the
 * session's `ArcMcpRelay` (`arc-mcp-relay.ts`). Its path is in the session's process environment and the bridge's
 * entry (`HARNESS_ARC_MCP_RELAY_ENV`), never a secret: the socket hands out no credential, and answers MCP lines as
 * the session, each connection for as long as the run of the session's credential it opened under lasts
 * (`arc-mcp-relay.ts`). On a paired computer Sidekick serves the same socket there
 * (`infra/node-process-stream-relay.ts`).
 *
 * A process of the gateway's user that finds the socket can act as the session's agent while the session lives; the
 * agent's own policy bounds that, and every harness on the host shares that user anyway (harness agents plan, "Known
 * limits"). It cannot take the session's credential away, which never leaves the gateway.
 */

import fs from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import type { RelayConnectionHandler } from "../../infra/relay-connection.js";
import { harnessMcpFolderPrefix } from "./arc-mcp-relay-sweep.js";
import type { ArcMcpRelay } from "./arc-mcp-relay.js";

/** A Unix socket path longer than this does not fit `sun_path` on every platform. */
const MAX_SOCKET_PATH = 100;
/** Connections one session's socket serves at once, as Sidekick's relay does. */
export const ARC_MCP_RELAY_MAX_CONNECTIONS = 8;

type Served = { dir: string; socketPath: string; server: Server; relay: ArcMcpRelay };

export class ArcMcpRelaySockets {
  private readonly served = new Map<string, Promise<Served | undefined>>();

  constructor(private readonly deps: { tmpDir?: () => string } = {}) {}

  /** The session's socket, opened on first ask for `relay`; undefined when it cannot be opened. */
  async socketPath(relay: ArcMcpRelay): Promise<string | undefined> {
    let served = this.served.get(relay.sessionKey);
    if (!served) {
      served = this.open(relay);
      this.served.set(relay.sessionKey, served);
    }
    return (await served)?.socketPath;
  }

  async close(sessionKey: string): Promise<void> {
    const served = this.served.get(sessionKey);
    this.served.delete(sessionKey);
    closeServed(await served);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.served.keys()].map((key) => this.close(key)));
  }

  private async open(relay: ArcMcpRelay): Promise<Served | undefined> {
    let dir: string;
    try {
      // mkdtemp makes the directory 0700: nobody but this user can reach a socket inside it.
      dir = fs.mkdtempSync(path.join((this.deps.tmpDir ?? os.tmpdir)(), harnessMcpFolderPrefix()));
    } catch {
      return undefined;
    }
    const socketPath = path.join(dir, "s");
    if (socketPath.length > MAX_SOCKET_PATH) {
      removeSocketDir(dir, socketPath);
      return undefined;
    }
    let connections = 0;
    const server = createServer((socket) => {
      socket.on("error", () => {});
      if (connections >= ARC_MCP_RELAY_MAX_CONNECTIONS) {
        socket.destroy();
        return;
      }
      connections += 1;
      socket.once("close", () => {
        connections -= 1;
      });
      serveSocket(socket, relay);
    });
    return await new Promise<Served | undefined>((resolve) => {
      server.once("error", () => {
        removeSocketDir(dir, socketPath);
        resolve(undefined);
      });
      server.listen(socketPath, () => {
        server.unref();
        resolve({ dir, socketPath, server, relay });
      });
    });
  }
}

/** One bridge's connection: the greeting first, then its lines to the relay and the relay's answers back. */
function serveSocket(socket: Socket, relay: ArcMcpRelay): void {
  socket.write(relay.greeting());
  const handler: RelayConnectionHandler = relay.serve({
    write: (data) =>
      new Promise<void>((resolve, reject) => {
        if (socket.destroyed) {
          reject(new Error("the bridge has gone"));
          return;
        }
        socket.write(data, (error) => (error ? reject(error) : resolve()));
      }),
    close: () => socket.destroy(),
  });
  socket.on("data", (chunk: Buffer) => handler.onData(chunk));
  // When the bridge ends its side the socket ends too (no half-open), and requests still waiting are let go: the
  // harness has stopped the bridge.
  socket.once("close", () => handler.onClosed());
}

function closeServed(served: Served | undefined): void {
  if (!served) {
    return;
  }
  served.relay.closeAll();
  served.server.close();
  removeSocketDir(served.dir, served.socketPath);
}

/**
 * Removes the socket and its directory, and nothing else: no recursive removal, since a harness runs as the same user
 * and could have put a link there. Anything else it left keeps the directory, harmlessly, in the temp folder.
 */
function removeSocketDir(dir: string, socketPath: string): void {
  try {
    fs.unlinkSync(socketPath);
  } catch {
    // already gone, or never made
  }
  try {
    fs.rmdirSync(dir);
  } catch {
    // not empty: left in the temp folder
  }
}
