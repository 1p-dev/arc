import {
  sessionIndexActiveSince,
  sessionIndexActivityPage,
  type SessionIndexActivityRow,
} from "../../chat-catalog/session-index.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";
import { readAgentJailStatus } from "../policy/local-resource-principal.js";
import { hasNoLinkOnTheWay } from "./chat-folder-links.js";
import { chatUploadFolderNamer } from "./chat-folder-name.js";
import { newestChatFileMs, removeChatFolder } from "./chat-upload-cleanup.js";
import {
  CHAT_FOLDER_ROOTS,
  chatUploadMeasureOf,
  decideChatUpload,
  measureChatFolders,
  measureChatUploads,
  type ChatFolderUsage,
  type ChatUploadLimits,
  type ChatUploadRefusal,
} from "./chat-upload-quota.js";

/**
 * Making room for a jailed chat's upload (operator ruling of 2026-10-20).
 *
 * When one more file would pass the agent's ceiling (`chat-upload-quota.ts`),
 * the folders of the agent's least recently active chats are deleted, oldest
 * first, until it fits; the uploading chat's own folder never is. Only when
 * that cannot make room is the file refused, as before: a chat over its own
 * quarter, which evicting other chats does nothing for, or an agent whose
 * other chats together hold too little to free. Nothing is evicted for a file
 * that would be refused anyway.
 *
 * LEAST RECENTLY ACTIVE. A chat's activity is the later of its row in the chat
 * index (`updatedAt`, which every message moves) and the newest file in its
 * folders. A folder no row names (its chat deleted before deletion took the
 * folder with it, or named under an identity since rotated) is as old as its
 * newest file. A chat in Trash is a chat: its folder may be evicted, and the
 * chat comes back without those files.
 *
 * WHAT GOES is a chat's folders, under both roots, removed as
 * `chat-upload-cleanup.ts` removes a deleted chat's: never through a link,
 * never anything else. The operator's own copies in the chat's `operator/`
 * subfolder stay: they are not counted, so evicting them would free nothing
 * the quota sees, and the operator's chat history names them. An operator's
 * own web chat holds nothing else, so it is never evicted at all. The chat's agent is told nothing; a later read finds the
 * file gone. Each eviction is logged by the folder's digest, never the session
 * key (`evt=chat-upload-evicted`).
 *
 * FAILS CLOSED. Only for an agent the registration says is jailed, only when
 * the chat index can be read, and only while each removal succeeds; otherwise
 * the file is refused, as a full agent's was before.
 *
 * The caller holds `withChatFoldersOf`: the measure, the evictions and the copy
 * that follows are one step per workspace.
 */

/** Refusals another chat's folder can relieve: the agent's, not the chat's own. */
const AGENT_LEVEL_REASONS: ReadonlySet<ChatUploadRefusal["reason"]> = new Set(["bytes", "files"]);

const SESSION_PAGE = 500;
/** 100,000 chats, newest first. A folder no row among them names counts by its newest file alone. */
const MAX_SESSION_PAGES = 200;

/** More chats than this moved during one scan is no answer (`readFoldersActiveSince`). */
const ACTIVE_SINCE_LIMIT = 1000;

/** Let other work run between two pages of the chat index (`readChatActivity`). */
const nextTurn = async () => await new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The refusal for one more file of `incomingBytes` in `chatFolder`'s chat, or
 * null once it fits, after evicting what it takes. See the header.
 */
export async function admitChatUpload(params: {
  workspaceDir: string;
  agentId: string;
  chatFolder: string;
  incomingBytes: number;
  limits: ChatUploadLimits;
}): Promise<ChatUploadRefusal | null> {
  const folders = await measureChatFolders(params.workspaceDir);
  const refusal = decideChatUpload(
    chatUploadMeasureOf(folders, params.chatFolder),
    params.incomingBytes,
    params.limits,
  );
  if (!refusal || !AGENT_LEVEL_REASONS.has(refusal.reason) || readAgentJailStatus(params.agentId) !== "jailed") {
    return refusal;
  }
  const candidates = [...folders.keys()].filter(
    (folder) => folder !== params.chatFolder && (folders.get(folder)?.files ?? 0) > 0,
  );
  // Could evicting every candidate make room at all? Asked before the chat
  // index is read (cleanup review, note 5). With a chat held to its quarter
  // it can, unless a root is a link, which no removal goes through.
  if (!(await canEvictionMakeRoom(folders, candidates, params))) {
    return refusal;
  }
  const scanStartedAt = Date.now();
  const activity = await readChatActivity(params.agentId, new Set(candidates));
  if (!activity) {
    return refusal;
  }
  const lastActive = (folder: string) => Math.max(activity.get(folder) ?? 0, folders.get(folder)?.newestMs ?? 0);
  const order = candidates.toSorted((a, b) => lastActive(a) - lastActive(b) || a.localeCompare(b));
  // A chat that took a message while the index was read a page at a time
  // moved above the scan's cursor and was never seen, so it was aged by its
  // files alone (cleanup review round 2, note 1). Whatever was active since the
  // scan began is skipped now, and the next oldest takes its place.
  const activeSince = readFoldersActiveSince(params.agentId, scanStartedAt);
  if (!activeSince) {
    return refusal;
  }
  const log = getTaggedLogger("sandbox-uploads");
  const measure = chatUploadMeasureOf(folders, params.chatFolder);
  for (const folder of order) {
    if (!decideChatUpload(measure, params.incomingBytes, params.limits)) {
      break;
    }
    if (activeSince.has(folder) || (await newestChatFileMs(params.workspaceDir, folder)) >= scanStartedAt) {
      log.info(
        { evt: "chat-upload-eviction-skipped", agent: params.agentId, folder, reason: "active" },
        "a jailed agent's chat became active while eviction chose; it keeps its files",
      );
      continue;
    }
    const usage = folders.get(folder);
    const removal = await removeChatFolder(params.workspaceDir, folder, { keepOperatorCopies: true });
    if (!removal.ok) {
      log.warn(
        {
          evt: "chat-upload-eviction-refused",
          agent: params.agentId,
          folder,
          reason: removal.reason,
          root: removal.root,
          code: removal.code,
        },
        "a jailed agent's least recently active chat could not be evicted safely; the upload may be refused",
      );
      break;
    }
    log.info(
      {
        evt: "chat-upload-evicted",
        agent: params.agentId,
        folder,
        bytes: usage?.bytes,
        files: usage?.files,
        lastActive: new Date(lastActive(folder)).toISOString(),
        forFolder: params.chatFolder,
      },
      "a jailed agent's least recently active chat lost its files to make room for a new upload",
    );
    measure.agent.bytes -= usage?.bytes ?? 0;
    measure.agent.files -= usage?.files ?? 0;
  }
  return decideChatUpload(
    await measureChatUploads(params.workspaceDir, params.chatFolder),
    params.incomingBytes,
    params.limits,
  );
}

/** Would the file fit with every candidate gone, and can any of them go (no root is a link)? */
async function canEvictionMakeRoom(
  folders: ReadonlyMap<string, ChatFolderUsage>,
  candidates: readonly string[],
  params: { workspaceDir: string; chatFolder: string; incomingBytes: number; limits: ChatUploadLimits },
): Promise<boolean> {
  if (candidates.length === 0 || chooseEvictions(folders, params, candidates).length === 0) {
    return false;
  }
  for (const root of CHAT_FOLDER_ROOTS) {
    if (!(await hasNoLinkOnTheWay(params.workspaceDir, root))) {
      return false;
    }
  }
  return true;
}

/** The fewest of `order`, from its start, whose going lets the file in; none when even all of them would not. */
function chooseEvictions(
  folders: ReadonlyMap<string, ChatFolderUsage>,
  params: { chatFolder: string; incomingBytes: number; limits: ChatUploadLimits },
  order: readonly string[],
): string[] {
  const measure = chatUploadMeasureOf(folders, params.chatFolder);
  for (const [index, folder] of order.entries()) {
    const usage = folders.get(folder);
    measure.agent.bytes -= usage?.bytes ?? 0;
    measure.agent.files -= usage?.files ?? 0;
    if (!decideChatUpload(measure, params.incomingBytes, params.limits)) {
      return order.slice(0, index + 1);
    }
  }
  return [];
}

/**
 * The folders of the agent's chats whose index row moved at or after `sinceMs`; null
 * when that cannot be told (the index unreadable, or more rows than a scan's
 * few seconds could move, which is no answer either).
 */
function readFoldersActiveSince(agentId: string, sinceMs: number): Set<string> | null {
  const name = chatUploadFolderNamer();
  if (!name) {
    return null;
  }
  try {
    const rows = sessionIndexActiveSince({
      agentId,
      since: new Date(sinceMs).toISOString(),
      limit: ACTIVE_SINCE_LIMIT,
    });
    return rows.length < ACTIVE_SINCE_LIMIT ? new Set(rows.map((row) => name(row.sessionKey))) : null;
  } catch {
    return null;
  }
}

/**
 * When each of `folders`' chats was last active by the chat index, in ms since
 * the epoch, for those a row names; null when the index cannot be read. Newest
 * rows first, so the first row naming a folder is its chat's latest. A page at
 * a time, keyset-paged, with other work let run between pages: an agent with
 * many chats never holds the event loop for all of them (cleanup review, note
 * 5). It stops once every folder is named.
 */
async function readChatActivity(agentId: string, folders: ReadonlySet<string>): Promise<Map<string, number> | null> {
  const name = chatUploadFolderNamer();
  if (!name) {
    return null;
  }
  const activity = new Map<string, number>();
  try {
    let before: SessionIndexActivityRow | undefined;
    for (let page = 0; page < MAX_SESSION_PAGES && activity.size < folders.size; page++) {
      if (page > 0) {
        await nextTurn();
      }
      const rows = sessionIndexActivityPage({ agentId, limit: SESSION_PAGE, ...(before ? { before } : {}) });
      before = rows.at(-1);
      for (const row of rows) {
        const folder = name(row.sessionKey);
        if (folders.has(folder) && !activity.has(folder)) {
          const at = Date.parse(row.updatedAt);
          activity.set(folder, Number.isFinite(at) ? at : 0);
        }
      }
      if (rows.length < SESSION_PAGE) {
        break;
      }
    }
  } catch {
    return null;
  }
  return activity;
}
