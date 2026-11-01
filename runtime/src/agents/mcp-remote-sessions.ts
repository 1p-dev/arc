/**
 * Remote MCP sessions kept across agent runs.
 *
 * Every agent run builds its MCP tools afresh (`pi-bundle-mcp-tools.ts`). For a
 * stdio server that is a local process; for a remote one it is a handshake of
 * four sequential HTTP requests (initialize, the initialized notice, the
 * event-stream GET, tools/list with prompts/list), about 2 s from mai to Meme,
 * before the model is called. So a remote server is connected once and its
 * session, tool list and prompt list are reused by later runs, of any agent, while its config entry is
 * unchanged.
 *
 * A kept session closes:
 *   - 10 minutes after the last run using it ended (idle);
 *   - at the first run after it turned an hour old (max age), which also picks
 *     up a server whose tool or prompt list changed;
 *   - when a tool call on it throws (a closed transport throws too);
 *   - when its config entry changes or goes: a changed entry is a new key and
 *     connects afresh, and the old session, no longer used, closes when idle.
 * A session a run is still using is never closed under it: a retired one stops
 * being handed out and closes when its last run ends.
 *
 * A server that failed to connect is not tried again for a minute, so a server
 * that is down or refusing does not hold up every run.
 *
 * Reuse changes nothing about what a request may do: a signed server's
 * requests are still checked against the live config, one by one, by the
 * signing fetch, so disabling its destination stops the next request.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Prompt, Tool } from "@modelcontextprotocol/sdk/types.js";
import { logDebug } from "../logger.js";

export const REMOTE_MCP_IDLE_MS = 10 * 60_000;
export const REMOTE_MCP_MAX_AGE_MS = 60 * 60_000;
export const REMOTE_MCP_RETRY_AFTER_FAILURE_MS = 60_000;

export type RemoteMcpConnection = {
  client: Client;
  transport: Transport;
  tools: Tool[];
  prompts: Prompt[];
};

/** One run's hold on a kept session. */
export type RemoteMcpLease = {
  client: Client;
  tools: Tool[];
  prompts: Prompt[];
  /** The run is done with the session. Safe to call more than once. */
  release: () => void;
  /** The session misbehaved: no later run gets it, and it closes once this run is done. */
  retire: (reason: string) => void;
};

type KeptSession = {
  key: string;
  serverName: string;
  ready: Promise<RemoteMcpConnection>;
  connection?: RemoteMcpConnection;
  openedAt: number;
  users: number;
  retired: boolean;
  closed: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
};

const sessions = new Map<string, KeptSession>();
const failedAt = new Map<string, number>();

/**
 * The key a session is kept under: the server's name, its whole config entry
 * (own fields only, as JSON writes them) and, for a signed server, its
 * destination's entry. Any change to either is a different session, so a
 * disabled destination's server connects afresh, is refused before anything
 * is signed, and offers no tools.
 */
export function remoteMcpSessionKey(serverName: string, rawServer: unknown, destination?: unknown): string {
  return JSON.stringify([serverName, rawServer, destination ?? null]);
}

function clearIdle(session: KeptSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
}

async function close(session: KeptSession, reason: string): Promise<void> {
  if (session.closed || !session.connection) {
    return;
  }
  session.closed = true;
  logDebug(`bundle-mcp: closed remote server "${session.serverName}" (${reason}).`);
  await session.connection.client.close().catch(() => {});
  await session.connection.transport.close().catch(() => {});
}

function retire(session: KeptSession, reason: string): void {
  if (session.retired) {
    return;
  }
  session.retired = true;
  clearIdle(session);
  if (sessions.get(session.key) === session) {
    sessions.delete(session.key);
  }
  if (session.users === 0) {
    void close(session, reason);
  } else {
    logDebug(`bundle-mcp: retired remote server "${session.serverName}" (${reason}); it closes when its runs end.`);
  }
}

function release(session: KeptSession): void {
  session.users -= 1;
  if (session.users > 0) {
    return;
  }
  if (session.retired) {
    void close(session, "retired");
    return;
  }
  session.idleTimer = setTimeout(() => retire(session, "idle"), REMOTE_MCP_IDLE_MS);
  session.idleTimer.unref?.();
}

function start(params: { key: string; serverName: string; open: () => Promise<RemoteMcpConnection> }): KeptSession {
  const session: KeptSession = {
    key: params.key,
    serverName: params.serverName,
    ready: params.open(),
    openedAt: Date.now(),
    users: 0,
    retired: false,
    closed: false,
  };
  sessions.set(params.key, session);
  session.ready.then(
    (connection) => {
      session.connection = connection;
      logDebug(`bundle-mcp: connected remote server "${session.serverName}"; kept for later runs.`);
    },
    () => {
      session.retired = true;
      if (sessions.get(params.key) === session) {
        sessions.delete(params.key);
      }
      failedAt.set(params.key, Date.now());
    },
  );
  return session;
}

/**
 * A kept session for this server, connecting it with `open` when there is none.
 * Null when the server failed to connect less than a minute ago. A connect
 * failure is thrown to every run that waited on it; `open` closes what it
 * opened before it throws.
 */
export async function acquireRemoteMcpSession(params: {
  key: string;
  serverName: string;
  open: () => Promise<RemoteMcpConnection>;
}): Promise<RemoteMcpLease | null> {
  const failure = failedAt.get(params.key);
  if (failure !== undefined) {
    if (Date.now() - failure < REMOTE_MCP_RETRY_AFTER_FAILURE_MS) {
      logDebug(`bundle-mcp: skipped remote server "${params.serverName}": it failed to start less than a minute ago.`);
      return null;
    }
    failedAt.delete(params.key);
  }
  let session = sessions.get(params.key);
  if (session?.connection && Date.now() - session.openedAt >= REMOTE_MCP_MAX_AGE_MS) {
    retire(session, "max age");
    session = undefined;
  }
  session ??= start(params);
  session.users += 1;
  clearIdle(session);
  let connection: RemoteMcpConnection;
  try {
    connection = await session.ready;
  } catch (error) {
    session.users -= 1;
    throw error;
  }
  const held = session;
  let released = false;
  return {
    client: connection.client,
    tools: connection.tools,
    prompts: connection.prompts,
    release: () => {
      if (!released) {
        released = true;
        release(held);
      }
    },
    retire: (reason) => retire(held, reason),
  };
}

/** Close every kept session now and forget past failures. For tests; a gateway that exits drops them with its process. */
export async function closeAllRemoteMcpSessions(): Promise<void> {
  const all = [...sessions.values()];
  sessions.clear();
  failedAt.clear();
  await Promise.allSettled(
    all.map(async (session) => {
      session.retired = true;
      clearIdle(session);
      await session.ready.catch(() => {});
      await close(session, "closed by the runtime");
    }),
  );
}
