/**
 * One connection to a relay socket, as the gateway serves it: bytes from whoever connected, and a way to answer and to
 * end it. Arc's MCP bridge connects to one per harness session (`acp/harness-client/arc-mcp-relay.ts`): the gateway's
 * own Unix socket on this installation (`acp/harness-client/arc-mcp-relay-socket.ts`), or Sidekick's on a paired
 * computer, carried over a process stream (`node-process-stream-relay.ts`). The server never knows which.
 */

export type RelayConnection = {
  /** Sends bytes to whoever connected, in order. Resolves once they are handed on; rejects once the connection is gone. */
  write(data: Uint8Array): Promise<void>;
  /** Ends the connection. Safe to call twice. */
  close(): void;
};

export type RelayConnectionHandler = {
  /** The next bytes whoever connected sent, in order. */
  onData(data: Uint8Array): void;
  /** The connection ended, from either side. Called once. */
  onClosed(): void;
};

/** Serves one connection; called once per connection, before any of its bytes. */
export type RelayServer = (connection: RelayConnection) => RelayConnectionHandler;
