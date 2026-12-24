/**
 * What the two file journeys share: reading a chat's transfer entries and an
 * instance's own transfer rows, putting files where a person's browser puts
 * them, and waiting without mistaking a busy instance for an answer.
 *
 * Moved, not rewritten, out of `file-transfer-journey.e2e.test.ts` when the
 * restart proof (`file-transfer-restart.e2e.test.ts`) came back as its own
 * file. Asserts nothing: a helper throws with the step named.
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../../src/a2a/two-instance-test-mode.js";
import { requireNodeSqlite } from "../../src/infra/node-sqlite.js";
import type { ChatAttachmentManifestRef } from "../../src/sessions/chat-attachment-manifest-codec.js";
import { isGatewayNotConnected } from "./instance-clients.js";
import { personRpc } from "./person-client.js";
import type { PlayerOneInstance } from "./player-one-instance.js";

/** The host's reply watch deadline. Well above the thirty second start grace; see `late-reply-poke`. */
export const HOST_WATCH_DEADLINE_MS = 120_000;
export const TEST_MODE_ENV = { [A2A_TWO_INSTANCE_TEST_ENV]: String(HOST_WATCH_DEADLINE_MS) };

export type HistoryRow = {
  role?: string;
  content?: string | Array<{ type?: string; text?: string }>;
  provenance?: { kind?: string; remoteAuthor?: { kind?: string } };
  playerOneSystem?: { type?: string; severity?: string; data?: { a2aTransfer?: TransferNotice } };
};

/** `data.a2aTransfer`, as `a2a/files/transfer-notice.ts` freezes it. */
export type TransferNotice = {
  set: string;
  state: string;
  side: string;
  filesTotal: number;
  filesDone: number;
  filesFailed: number;
  bytesTotal: number;
  bytesDone: number;
  reason?: string;
  folder?: string;
  names?: string[];
  skipped?: number;
};

export type Workspace = { id: string; localPath: string; agentId?: string; kind?: string };

export function textOf(rows: HistoryRow[]): string {
  return rows
    .flatMap((row) => {
      const content = row.content;
      if (typeof content === "string") {
        return [content];
      }
      return Array.isArray(content) ? content.map((part) => part?.text ?? "") : [];
    })
    .join("\n");
}

/** Thrown inside `until` to say the answer is in and it is NO: waiting longer cannot change it. */
export class Settled extends Error {}

export async function until<T>(params: {
  what: string;
  deadlineMs: number;
  read: () => Promise<T | undefined | null | false> | T | undefined | null | false;
  pollMs?: number;
}): Promise<T> {
  const deadline = Date.now() + params.deadlineMs;
  let lastFailure = "nothing has been read yet";
  while (Date.now() < deadline) {
    try {
      const value = await params.read();
      if (value !== undefined && value !== null && value !== false) {
        return value;
      }
      lastFailure = "the condition has not held yet";
    } catch (error) {
      if (error instanceof Settled) {
        throw error;
      }
      // A busy full-boot instance drops sockets. That is a retry, not an answer.
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, params.pollMs ?? 2_000));
  }
  throw new Error(`${params.what} did not happen within ${params.deadlineMs}ms; last: ${lastFailure}`);
}

/** One instance's database file, read straight off disk. WAL lets a reader in. */
export function readRows<T>(file: string, sql: string, ...params: unknown[]): T[] {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...(params as never[])) as T[];
  } finally {
    db.close();
  }
}

export const playerOneDb = (instance: PlayerOneInstance): string => path.join(instance.stateDir, "1p.db");

/**
 * A STOPPED instance's database, read with an ordinary connection: nobody is
 * writing it, and a read-only connection cannot recover the write-ahead log a
 * SIGKILL leaves behind. Reading changes nothing a boot would see. Moved, not
 * rewritten, out of `file-transfer-restart.e2e.test.ts` (`readDead`), so the
 * share restart proof reads a dead instance the same way.
 */
export function readStoppedInstanceRows<T>(instance: PlayerOneInstance, sql: string, ...params: unknown[]): T[] {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(playerOneDb(instance));
  try {
    return db.prepare(sql).all(...(params as never[])) as T[];
  } finally {
    db.close();
  }
}

export type SetRow = { set_id: string; direction: string; state: string; receipt_state: string; file_count: number };
/** The component's own rows for every set one instance holds, oldest first. */
export function transferSets(instance: PlayerOneInstance): SetRow[] {
  return readRows<SetRow>(
    playerOneDb(instance),
    "SELECT set_id, direction, state, receipt_state, file_count FROM instance_transfer_sets ORDER BY rowid",
  );
}

export async function history(instance: PlayerOneInstance, sessionKey: string): Promise<HistoryRow[]> {
  const reply = await instance.rpc<{ messages?: HistoryRow[] }>("chat.history", { sessionKey, limit: 400 });
  return reply.messages ?? [];
}

/** Every `a2a-transfer` entry a chat holds for one set, oldest first. */
export function entriesFor(
  rows: HistoryRow[],
  set: string,
): Array<{ notice: TransferNotice; text: string; row: HistoryRow }> {
  return rows.flatMap((row) => {
    const notice = row.playerOneSystem?.type === "a2a-transfer" ? row.playerOneSystem.data?.a2aTransfer : undefined;
    return notice?.set === set ? [{ notice, text: textOf([row]), row }] : [];
  });
}

/** The newest set tag a chat has an entry for that is not in `known`. */
export function freshSetTag(rows: HistoryRow[], known: ReadonlySet<string>): string | undefined {
  for (const row of rows.toReversed()) {
    const set = row.playerOneSystem?.type === "a2a-transfer" ? row.playerOneSystem.data?.a2aTransfer?.set : undefined;
    if (set && !known.has(set)) {
      return set;
    }
  }
  return undefined;
}

export function setTagsIn(rows: HistoryRow[]): Set<string> {
  const tags = new Set<string>();
  for (const row of rows) {
    const set = row.playerOneSystem?.type === "a2a-transfer" ? row.playerOneSystem.data?.a2aTransfer?.set : undefined;
    if (set) {
      tags.add(set);
    }
  }
  return tags;
}

export const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export function sha256OfFile(file: string): string {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (let read = fs.readSync(fd, buffer); read > 0; read = fs.readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/** An agent's own workspace, ASKED of the instance: its id and where it is on disk. Never a guessed path. */
export async function agentWorkspace(instance: PlayerOneInstance, agentId: string): Promise<Workspace> {
  // Boot can name an agent in `agents.list` shortly before its workspace row is registered, so ask until it is.
  return await until({
    what: `"${instance.name}" registering a workspace of its own for agent "${agentId}"`,
    deadlineMs: 60_000,
    pollMs: 250,
    read: async () => {
      const list = await instance.rpc<Workspace[]>("workspace.list", {});
      const found = list.find((workspace) => workspace.agentId === agentId && workspace.kind === "agent");
      if (!found?.localPath) {
        throw new Error(`no such row in ${JSON.stringify(list)}`);
      }
      return found;
    },
  });
}

export async function defaultAgentId(instance: PlayerOneInstance): Promise<string> {
  const roster = await instance.rpc<{ defaultId?: string }>("agents.list", {});
  if (!roster.defaultId) {
    throw new Error(`"${instance.name}" names no default agent: ${JSON.stringify(roster)}`);
  }
  return roster.defaultId;
}

export type Attached = { ref: ChatAttachmentManifestRef; sha256: string };

/** A small file, put where the browser puts a chat's attachment: through the workspace upload RPC. */
export async function upload(
  instance: PlayerOneInstance,
  workspace: Workspace,
  relPath: string,
  bytes: Buffer,
  mimeType: string,
): Promise<Attached> {
  await personRpcWhenConnected(instance, "workspace.files.upload", {
    workspaceId: workspace.id,
    path: relPath,
    contentBase64: bytes.toString("base64"),
  });
  return {
    ref: {
      workspaceId: workspace.id,
      path: relPath,
      fileName: path.posix.basename(relPath),
      mimeType,
      size: bytes.length,
    },
    sha256: sha256(bytes),
  };
}

/** A large file, written where the workspace ROW says the workspace is: far too large for one RPC frame. */
export function writeLarge(workspace: Workspace, relPath: string, size: number): Attached {
  const file = path.join(workspace.localPath, relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const block = randomBytes(1024 * 1024);
  const fd = fs.openSync(file, "w");
  try {
    for (let written = 0; written < size; ) {
      // Each piece differs, so a range served from the wrong offset cannot hash right.
      block.writeUInt32LE(written >>> 0, 0);
      const take = Math.min(block.length, size - written);
      fs.writeSync(fd, block, 0, take);
      written += take;
    }
  } finally {
    fs.closeSync(fd);
  }
  return {
    ref: {
      workspaceId: workspace.id,
      path: relPath,
      fileName: path.posix.basename(relPath),
      mimeType: "application/octet-stream",
      size,
    },
    sha256: sha256OfFile(file),
  };
}

/**
 * One RPC as the person, tried again ONLY when the socket was down.
 *
 * A busy full-boot instance drops the person's client now and then and the
 * client reconnects by itself; a call made in that gap throws before anything
 * is sent. Every call made through here carries its own idempotency key or is a
 * plain write of fixed bytes, so asking again is safe.
 */
export async function personRpcWhenConnected<T>(
  instance: PlayerOneInstance,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  return await until<{ reply: T }>({
    what: `the person's client on "${instance.name}" was connected for ${method}`,
    deadlineMs: 120_000,
    read: async () => {
      try {
        return { reply: await personRpc<T>(instance, method, params) };
      } catch (error) {
        if (isGatewayNotConnected(error)) {
          return undefined;
        }
        throw new Settled(`${method} was refused: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  }).then((taken) => taken.reply);
}
