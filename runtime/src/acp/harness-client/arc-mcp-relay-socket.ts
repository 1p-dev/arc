/**
 * The Unix socket Arc's MCP bridge connects to for a harness session on this installation
 * (`arc-mcp-bridge-script.ts`): one per session, in a temp folder only the gateway's user can enter, served by the
 * session's `ArcMcpRelay` (`arc-mcp-relay.ts`). Its path is in the session's process environment and the bridge's
 * entry (`HARNESS_ARC_MCP_RELAY_ENV`), never a secret: the socket hands out no credential, and answers MCP lines as
 * the session. Each socket is one run's (`credential.ts`, "One run of the harness"): a launch in a later run gets a
 * new socket, and the earlier one closes with its connections, so a harness process Arc lost track of can neither
 * stay connected nor connect again under the later run (`arc-mcp-relay.ts`). On a paired computer Sidekick serves the
 * same socket there (`infra/node-process-stream-relay.ts`), bound to the run of its stream's launch.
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

type Served = {
  dir: string;
  socketPath: string;
  server: Server;
  /** The bridges connected to this socket, ended with it. */
  sockets: Set<Socket>;
  run: string | undefined;
};

export class ArcMcpRelaySockets {
  private readonly served = new Map<string, Promise<Served | undefined>>();

  constructor(private readonly deps: { tmpDir?: () => string } = {}) {}

  /**
   * The socket for a launch of the session in its run now: the one it has when it is that run's, else a new one, and
   * the earlier run's closes with its connections. Undefined when it cannot be opened.
   */
  async socketPath(relay: ArcMcpRelay): Promise<string | undefined> {
    const key = relay.sessionKey;
    const run = relay.run();
    const prior = this.served.get(key);
    if (prior) {
      const held = await prior;
      if (held && held.run === run) {
        return held.socketPath;
      }
      // Another run's, or one that failed to open: let it go, if nothing replaced it meanwhile.
      if (this.served.get(key) === prior) {
        this.served.delete(key);
        closeServed(held);
      }
    }
    let served = this.served.get(key);
    if (!served) {
      served = this.open(relay, run);
      this.served.set(key, served);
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

  private async open(relay: ArcMcpRelay, run: string | undefined): Promise<Served | undefined> {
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
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      socket.on("error", () => {});
      if (sockets.size >= ARC_MCP_RELAY_MAX_CONNECTIONS) {
        socket.destroy();
        return;
      }
      sockets.add(socket);
      socket.once("close", () => {
        sockets.delete(socket);
      });
      serveSocket(socket, relay, run);
    });
    return await new Promise<Served | undefined>((resolve) => {
      server.once("error", () => {
        removeSocketDir(dir, socketPath);
        resolve(undefined);
      });
      server.listen(socketPath, () => {
        server.unref();
        resolve({ dir, socketPath, server, sockets, run });
      });
    });
  }
}

/** One bridge's connection: the greeting first, then its lines to the relay, bound to the socket's run, and back. */
function serveSocket(socket: Socket, relay: ArcMcpRelay, run: string | undefined): void {
  socket.write(relay.greeting());
  const handler: RelayConnectionHandler = relay.serverFor(run)({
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
  // A Set's iteration takes an entry deleted under it in its stride: each socket's close removes it.
  for (const socket of served.sockets) {
    socket.destroy();
  }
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
