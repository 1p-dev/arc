/**
 * Where a transferred set's bytes come from and where they land, on this instance.
 *
 * THE LOCAL-RESOURCE PORTS of the instance transfer adapter: `openSource`,
 * `admitStorage`, `findExisting`, `publish`, and the two small strings the
 * component stores verbatim and hands back after a restart, the SOURCE
 * REFERENCE and the DESTINATION HANDLE. The authority ports are
 * `transfer-authority.ts`; the assembly is `instance-transfer-adapter.ts`.
 *
 * A SOURCE IS OPENED UNDER THE SENDING ACTOR'S OWN AUTHORITY, EVERY TIME. The
 * reference records who shared the file (`actorAgentId`, and the chat it was
 * shared from), and `requireWorkspaceFileAccess` is asked again on every open:
 * a share does not outlive the sharer's access to the file, and nothing is ever
 * resolved under the peer's authority, because the peer has none here.
 *
 * `openSource` THROWS FOR A TRANSIENT FAULT AND REFUSES ONLY FOR A PERMANENT ONE
 * (the component's review, N3). The component turns every refusal into
 * `content_missing`, which ends that entry for good at the receiver, and a throw
 * into a retryable 503. So "no such file", "not a regular file", "outside its
 * workspace", "the sharer may no longer read it" and "a gateway store the agent
 * file policy protects" refuse; a descriptor limit, an I/O error and anything
 * else the filesystem may get over are thrown.
 *
 * THE DESTINATION IS A HANDLE, NEVER A PATH. The component stores it verbatim
 * in `1p.db` and compares it by string equality on a repeated `accept`
 * (review, question 7.5), so it is the chat's session key and the set id and
 * nothing else, and `resolveA2aTransferDestination` is asked AFRESH in
 * `admitStorage`, `findExisting` and `publish`. Accepted edge: a chat moved to
 * another project in the middle of a transfer lands the rest of the set in the
 * new workspace.
 *
 * `publish` IS THE WORKSPACE'S OWN UPLOAD COMMIT, which already owns everything
 * the component leaves to its consumer: physical containment re-asserted either
 * side of the staging, no symlinked component, a copy staged BESIDE the target
 * (so the component's temp root may be another filesystem) and linked into
 * place, an identical file already there answered as done (so a publish
 * repeated across a crash is a no-op), and a different one refused rather than
 * overwritten. The access check asks for `manage`, because this writes, and the
 * structural guard every write tool asks is asked here too: a peer's relative
 * path must never create standing instructions, at any depth.
 *
 * REUSE. `resolveA2aTransferDestination`, `resolveAccessibleRef`,
 * `structuralPathRefusal`, `isAgentWriteOnlyWorkspaceFile`,
 * `writeWorkspaceFileFromLocalPath`, `openFileWithinRoot`, `reserveStorage`.
 * New mechanism count: zero.
 */

import { createHash } from "node:crypto";
import { isChatFolderName } from "../../agents/sandbox/chat-folder-name.js";
import { withChatFoldersOf } from "../../agents/sandbox/chat-folder-queue.js";
import { isAgentWriteOnlyWorkspaceFile } from "../../canon/agent-write-only-workspace-files.js";
import {
  AgentProtectedPathError,
  dropKeptAgentProtectedPathPolicy,
  keptAgentProtectedPathPolicy,
} from "../../infra/agent-protected-path.js";
import { openFileWithinRoot, SafeOpenError, type SafeOpenResult } from "../../infra/fs-safe.js";
import type { StatfsFn } from "../../infra/resource-disk.js";
import { reserveStorage } from "../../infra/storage-admission.js";
import type {
  TransferRefusal,
  TransferReservation,
  TransferSource,
  TransferStatus,
} from "../../instance-transfer/index.js";
import { requireWorkspaceFileAccess } from "../../workspaces/access.js";
import { writeWorkspaceFileFromLocalPath } from "../../workspaces/files.js";
import { resolveAccessibleRef, structuralPathRefusal } from "../../workspaces/tools/shared.js";
import { resolveA2aTransferDestination } from "./transfer-destination.js";
import { A2A_TRANSFER_INBOX_FOLDER } from "./transfer-inbox-folder.js";

const refuse = (reason: TransferRefusal["reason"]): TransferRefusal => ({ ok: false, reason });

/** A file this instance offers: where it is, and under whose authority it was shared. */
export type A2aTransferSourceRef = {
  workspaceId: string;
  /** Workspace-relative. */
  path: string;
  /** The LOCAL actor that shared it. Never the peer, never an imported agent. */
  actorAgentId: string;
  /** The chat it was shared from, which is what scopes the actor to a project workspace. */
  sessionKey?: string;
};

export function encodeA2aTransferSourceRef(ref: A2aTransferSourceRef): string {
  return JSON.stringify({
    v: 1,
    workspaceId: ref.workspaceId,
    path: ref.path,
    actorAgentId: ref.actorAgentId,
    ...(ref.sessionKey ? { sessionKey: ref.sessionKey } : {}),
  });
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function decodeSourceRef(sourceRef: string): A2aTransferSourceRef | null {
  try {
    const value = JSON.parse(sourceRef) as Record<string, unknown>;
    if (value?.v !== 1 || !nonEmpty(value.workspaceId) || !nonEmpty(value.path) || !nonEmpty(value.actorAgentId)) {
      return null;
    }
    return {
      workspaceId: value.workspaceId,
      path: value.path,
      actorAgentId: value.actorAgentId,
      ...(nonEmpty(value.sessionKey) ? { sessionKey: value.sessionKey } : {}),
    };
  } catch {
    return null;
  }
}

/** `openSource`. See the header for what refuses and what throws. */
export async function openA2aTransferSource(sourceRef: string): Promise<TransferSource | TransferRefusal> {
  const ref = decodeSourceRef(sourceRef);
  if (!ref) {
    return refuse("content_missing");
  }
  let rootDir: string;
  try {
    const access = await requireWorkspaceFileAccess(
      ref.workspaceId,
      undefined,
      ref.path,
      { agentId: ref.actorAgentId, ...(ref.sessionKey ? { sessionKey: ref.sessionKey } : {}) },
      "use",
    );
    rootDir = access.workspace.localPath;
  } catch {
    // The access layer's throw IS its answer: the sharer may not read this now.
    return refuse("unauthorized");
  }
  let opened: SafeOpenResult;
  try {
    opened = await openFileWithinRoot({ rootDir, relativePath: ref.path });
  } catch (error) {
    if (error instanceof SafeOpenError) {
      return refuse("content_missing");
    }
    throw error;
  }
  // The gateway's own stores (config, credentials, pairing, sessions, vault)
  // never leave this instance, even from a workspace that contains them: the
  // agent file policy is asked of the file actually opened, on every open.
  try {
    await keptAgentProtectedPathPolicy().assertPath({ path: opened.realPath, operation: "read" });
  } catch (error) {
    await opened.handle.close().catch(() => {});
    if (error instanceof AgentProtectedPathError) {
      return refuse("unauthorized");
    }
    dropKeptAgentProtectedPathPolicy();
    throw error;
  }
  return { handle: opened.handle };
}

/** The handle `accept` is given. The same chat and set always spell the same string. */
export function encodeA2aTransferDestination(params: { sessionKey: string; setId: string }): string {
  return JSON.stringify({ v: 1, sessionKey: params.sessionKey, setId: params.setId });
}

/** A received file, as the workspace reference a chat entry's `data` carries. */
export type A2aTransferPublishedRef = { workspaceId: string; path: string };

export function decodeA2aTransferPublishedRef(publishedRef: string): A2aTransferPublishedRef | null {
  try {
    const value = JSON.parse(publishedRef) as Record<string, unknown>;
    return nonEmpty(value?.workspaceId) && nonEmpty(value?.path)
      ? { workspaceId: value.workspaceId, path: value.path }
      : null;
  } catch {
    return null;
  }
}

/**
 * The files of a set that really landed here, as local references.
 *
 * ONLY WHERE THE ENTRY'S OWN STATE IS `arrived` (the component's review, X1). A
 * peer's manifest entry once carried a planted `publishedRef` into the
 * receiver's row, where nothing local overwrote it on an entry that then
 * failed, so a reader taking every entry with a reference would have attached a
 * path the PEER named. The component has closed that; the rule stays on this
 * side of the boundary too, because `arrived` is written only after this
 * instance's own `publish` answered and no other state can say that.
 */
export function a2aTransferArrivedRefs(status: Pick<TransferStatus, "files">): A2aTransferPublishedRef[] {
  const refs: A2aTransferPublishedRef[] = [];
  for (const file of status.files) {
    const ref =
      file.state === "arrived" && typeof file.publishedRef === "string"
        ? decodeA2aTransferPublishedRef(file.publishedRef)
        : null;
    if (ref) {
      refs.push(ref);
    }
  }
  return refs;
}

type Landing = {
  workspaceId: string;
  workspaceRoot: string;
  /** Workspace-relative: `<inbox>/<tag>`, or that plus one file's relative path. */
  path: string;
  resolved: Awaited<ReturnType<typeof resolveAccessibleRef>>;
};

/**
 * Where a set lands, as its consumer resolved it on this side: the workspace,
 * the LOCAL agent whose `manage` writes there, the chat that scopes it, and the
 * workspace-relative folder. A2A's comes from `resolveA2aTransferDestination`;
 * a share's from `sharing/files/destination.ts`. Never a path a peer named.
 */
export type TransferLandingTarget = {
  workspaceId: string;
  actorAgentId: string;
  sessionKey: string;
  folder: string;
};

/**
 * The handle, resolved NOW, under the local writer's `manage`.
 *
 * Null is `destination_unavailable` in every caller: a handle this module did
 * not write, a chat whose agent has no workspace, and a writer that may not
 * write there are one answer.
 */
async function land(destination: string, relativePath?: string): Promise<Landing | null> {
  let handle: Record<string, unknown>;
  try {
    handle = JSON.parse(destination) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (handle?.v !== 1 || !nonEmpty(handle.sessionKey) || !nonEmpty(handle.setId)) {
    return null;
  }
  const target = resolveA2aTransferDestination({ sessionKey: handle.sessionKey, setId: handle.setId });
  return target ? await landTransferAt(target, relativePath) : null;
}

/** A consumer's own landing, resolved NOW under its writer's `manage`; null is `destination_unavailable`. */
export async function landTransferAt(target: TransferLandingTarget, relativePath?: string): Promise<Landing | null> {
  const path = relativePath === undefined ? target.folder : `${target.folder}/${relativePath}`;
  try {
    // `manage` AND NOT `use`, although no test can tell them apart today: `use` is the READ requirement, and
    // inside a registered Memory root it is literally read access, so it would publish a peer's file under a tree
    // the writer may only read; it cannot be seen to bite because every destination the one owner can return
    // (a project's default workspace, whose link the store forces to `manage`, or an agent's own) has a writer
    // that holds both, so do not "simplify" it.
    const resolved = await resolveAccessibleRef(
      target.workspaceId,
      undefined,
      { agentId: target.actorAgentId, sessionKey: target.sessionKey },
      "manage",
      path,
    );
    return resolved.workspaceRoot
      ? { workspaceId: resolved.workspaceId, workspaceRoot: resolved.workspaceRoot, path, resolved }
      : null;
  } catch {
    return null;
  }
}

/**
 * `admitStorage`: publication space for the WHOLE outstanding set, before any byte.
 *
 * The component reserves its own staging space; this is only what the workspace
 * will hold. The label keeps a private path out of a refusal that travels.
 */
export async function admitA2aTransferStorage(
  bytes: number,
  destination: string,
  /** For a test. Production measures the real filesystem. */
  seams: { statfs?: StatfsFn } = {},
): Promise<TransferReservation | TransferRefusal> {
  return await admitLandingStorage(bytes, await land(destination), seams);
}

/** `admitStorage` for a consumer's own landing. */
export async function admitTransferStorageAt(
  bytes: number,
  target: TransferLandingTarget,
  seams: { statfs?: StatfsFn } = {},
): Promise<TransferReservation | TransferRefusal> {
  return await admitLandingStorage(bytes, await landTransferAt(target), seams);
}

async function admitLandingStorage(
  bytes: number,
  landing: Landing | null,
  seams: { statfs?: StatfsFn },
): Promise<TransferReservation | TransferRefusal> {
  if (!landing) {
    return refuse("destination_unavailable");
  }
  const demand = (peakBytes: number) => [
    { path: `${landing.workspaceRoot}/${landing.path}`, peakBytes, label: "the received files" },
  ];
  const admitted = await reserveStorage({ demands: demand(bytes), ...(seams.statfs ? { statfs: seams.statfs } : {}) });
  if (!admitted.ok) {
    return refuse("storage_refused");
  }
  return {
    release: admitted.reservation.release,
    // A recheck never reserves (`infra/storage-admission.ts`). How often it is asked is the
    // component's to bound (4 MiB of new data AND two seconds, its README), so every ask measures.
    revalidate: async ({ publishBytes }) => {
      const again = await admitted.reservation.revalidate(demand(publishBytes));
      return again.ok ? { ok: true } : refuse("storage_refused");
    },
  };
}

function publishedRef(landing: Landing, path: string): { publishedRef: string } {
  return { publishedRef: JSON.stringify({ workspaceId: landing.workspaceId, path }) };
}

/**
 * `findExisting`: the file is already where this set would put it, PROVED by hashing it now.
 *
 * A name or a length alone is never a match. The folder is this set's own, so
 * what this finds is a file this very set published before a crash lost the row.
 */
export async function findExistingA2aTransferFile(p: {
  destination: string;
  relativePath: string;
  sha256: string;
  length: number;
}): Promise<{ publishedRef: string } | null> {
  try {
    return await findExistingAt(await land(p.destination, p.relativePath), p);
  } catch {
    return null;
  }
}

/** `findExisting` for a consumer's own landing: proved by hashing, never by a name. */
export async function findExistingTransferFileAt(
  target: TransferLandingTarget,
  p: { relativePath: string; sha256: string; length: number },
): Promise<{ publishedRef: string } | null> {
  try {
    return await findExistingAt(await landTransferAt(target, p.relativePath), p);
  } catch {
    return null;
  }
}

async function findExistingAt(
  landing: Landing | null,
  p: { sha256: string; length: number },
): Promise<{ publishedRef: string } | null> {
  try {
    if (!landing) {
      return null;
    }
    const opened = await openFileWithinRoot({ rootDir: landing.workspaceRoot, relativePath: landing.path });
    try {
      if (opened.stat.size !== p.length) {
        return null;
      }
      const hash = createHash("sha256");
      for await (const chunk of opened.handle.createReadStream({ autoClose: false })) {
        hash.update(chunk as Buffer);
      }
      return hash.digest("hex") === p.sha256 ? publishedRef(landing, landing.path) : null;
    } finally {
      await opened.handle.close().catch(() => {});
    }
  } catch {
    return null;
  }
}

/** `publish`: one fully verified partial into the set's own folder. See the header. */
export async function publishA2aTransferFile(p: {
  tempPath: string;
  relativePath: string;
  destination: string;
}): Promise<{ publishedRef: string } | TransferRefusal> {
  return await publishAt(await land(p.destination, p.relativePath), p.tempPath, "a2a_transfer_receive");
}

/** `publish` for a consumer's own landing: the same commit, guards and refusals as A2A's. */
export async function publishTransferFileAt(
  target: TransferLandingTarget,
  p: { tempPath: string; relativePath: string },
  options: { toolName: string },
): Promise<{ publishedRef: string } | TransferRefusal> {
  return await publishAt(await landTransferAt(target, p.relativePath), p.tempPath, options.toolName);
}

async function publishAt(
  landing: Landing | null,
  tempPath: string,
  toolName: string,
): Promise<{ publishedRef: string } | TransferRefusal> {
  if (!landing) {
    return refuse("destination_unavailable");
  }
  // The guard throws for a path it cannot place (one that leaves the workspace)
  // and for anything its lookups throw. A throw is a refusal here, never a
  // pass and never a retry: uncaught it would reach the component as a
  // retryable fault, and a guard that cannot answer will not answer next time.
  let structural: ReturnType<typeof structuralPathRefusal>;
  try {
    structural = structuralPathRefusal({
      resolved: landing.resolved,
      relPath: landing.path,
      verb: "write",
      toolName,
    });
  } catch {
    return refuse("destination_unavailable");
  }
  if (structural || isAgentWriteOnlyWorkspaceFile(landing.path)) {
    return refuse("destination_unavailable");
  }
  try {
    const commit = async () =>
      await writeWorkspaceFileFromLocalPath(
        { provider: "local", uri: landing.workspaceRoot },
        landing.path,
        tempPath,
        false,
      );
    // A jailed chat's set (`inbox/<chat>/<set>/`) is written in its workspace's
    // chat-folder turn, so an eviction or a deleted chat's folders going never
    // takes a file from under the reference this returns
    // (`agents/sandbox/chat-folder-queue.ts`).
    const written = isJailedChatInboxPath(landing.path)
      ? await withChatFoldersOf(landing.workspaceRoot, commit)
      : await commit();
    return publishedRef(landing, written.path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOSPC" || code === "EDQUOT") {
      return refuse("storage_refused");
    }
    // The commit's own named refusals are permanent: a different file already
    // there, a symlinked component, a path that left the workspace. Anything the
    // filesystem may get over is retryable, inside the component's bounded attempts.
    return refuse(code ? "unavailable" : "destination_unavailable");
  }
}

/** `inbox/<chat>/...`: the shape a jailed chat's set folder has, and no other set's (`a2aTransferInboxFolder`). */
function isJailedChatInboxPath(relativePath: string): boolean {
  const [root, folder] = relativePath.split("/");
  return root === A2A_TRANSFER_INBOX_FOLDER && folder !== undefined && isChatFolderName(folder);
}
