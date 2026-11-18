/**
 * A `trash-purge` card (canon `permission-requests-trash.ts`), checked before it is raised and applied at the
 * operator's Allow. Both read the scope again through the one reader (`trash/purge-scope.ts`): before the card, so
 * the project's name and the count it shows are the runtime's own and never the asking agent's; at Allow, so a
 * Trash that changed since the card was shown (a chat added, restored or deleted, the same count of other chats
 * included) deletes nothing, and the card says to ask again.
 *
 * The deletion itself is the agents' existing permanent delete (`runDeleteOp`, trash-ops.ts), one root chat and its
 * subtree at a time, as the Trash page deletes them. A root that left the Trash meanwhile is not touched, and one
 * with a live chat linked under it is refused, since that chat is not in the count the operator said yes to.
 */

import type { TrashPurgeRequestChange } from "../../../canon/permission-requests-trash.js";
import { withLoopbackGateway, type LoopbackGatewayClient } from "../../../gateway/loopback/client.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { trashChatSubtreeKeys } from "../../../trash/chat-trash.js";
import {
  readTrashPurgeSet,
  trashProjectName,
  type TrashPurgeScope,
  type TrashPurgeSet,
} from "../../../trash/purge-scope.js";
import { getTrashItem } from "../../../trash/store.js";
import { CHAT_TRASH_TYPE } from "../../../trash/types.js";
import { runDeleteOp } from "./trash-ops.js";

const log = createSubsystemLogger("trash/purge");

export function trashPurgeScopeOf(change: TrashPurgeRequestChange): TrashPurgeScope {
  switch (change.scope) {
    case "selection":
      return { scope: "selection", keys: change.keys ?? [] };
    case "project":
      return { scope: "project", projectId: change.projectId ?? "", includeHidden: change.includeHidden === true };
    case "all":
      return { scope: "all", includeHidden: change.includeHidden === true };
  }
}

function chats(count: number): string {
  return count === 1 ? "1 chat" : `${count} chats`;
}

/** How the set read now differs from the card's, or null when it is the same. */
function changedSince(change: TrashPurgeRequestChange, set: TrashPurgeSet): string | null {
  if (set.missing.length > 0) {
    return `${set.missing.join(", ")} ${set.missing.length === 1 ? "is" : "are"} no longer in the Trash`;
  }
  if (set.count !== change.count) {
    return `it would now delete ${chats(set.count)}, not the ${chats(change.count)} the card counted`;
  }
  return set.digest === change.digest ? null : `it holds ${chats(set.count)} there, but not the ones the card counted`;
}

/**
 * Why the card cannot be raised as asked, or null. The gateway asks this before the card goes up, whatever raised it.
 */
export function checkTrashPurgeChange(change: TrashPurgeRequestChange): string | null {
  if (change.scope === "project") {
    const name = trashProjectName(change.projectId ?? "");
    if (name !== change.projectName) {
      return `the project ${change.projectId} is called ${name}, so the card would name it wrongly`;
    }
  }
  const differs = changedSince(change, readTrashPurgeSet(trashPurgeScopeOf(change)));
  return differs ? `the Trash changed while this was asked (${differs}); read it again and ask again` : null;
}

/**
 * The live chats linked under a chat in the Trash, which deleting its tree would take with it, or the chat itself when
 * its key resolves to another one. Read without side effects, before the delete stops any run in the tree.
 */
async function liveChatsUnder(c: LoopbackGatewayClient, root: string): Promise<string[]> {
  const group = await c.request<{ activeKey?: string; members?: Array<{ key?: string; childKeys?: string[] }> }>(
    "session_group.get",
    { key: root },
  );
  const start = group?.activeKey?.trim() || root;
  if (start !== root) {
    return [start];
  }
  const byKey = new Map(
    (group?.members ?? []).filter((member) => typeof member.key === "string").map((member) => [member.key!, member]),
  );
  const seen = new Set<string>([start]);
  const queue = [...(byKey.get(start)?.childKeys ?? [])];
  const live: string[] = [];
  while (queue.length > 0) {
    const key = queue.shift()!.trim();
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (!getTrashItem(CHAT_TRASH_TYPE, key)) {
      live.push(key);
    }
    queue.push(...(byKey.get(key)?.childKeys ?? []));
  }
  return live;
}

export type TrashPurgeOutcome = {
  deleted: number;
  /** Roots not deleted, each with the chats its tree holds and why. */
  failed: Array<{ key: string; chats: number; error: string }>;
  /** Roots that left the Trash between the check and their turn, untouched. */
  left: string[];
};

export type TrashPurgeDeps = {
  withGateway: <T>(use: (client: LoopbackGatewayClient) => Promise<T>) => Promise<T>;
};

/**
 * One purge at a time, so a second card's check reads the Trash the first one left, not the one it is emptying.
 * On `globalThis`: the plugin loader may evaluate this module twice.
 */
const queue = resolveGlobalSingleton<{ tail: Promise<unknown> }>(Symbol.for("player-one.trash-purge.queue"), () => ({
  tail: Promise.resolve(),
}));

async function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const turn = queue.tail.then(work, work);
  queue.tail = turn.catch(() => undefined);
  return await turn;
}

/** Deletes one root's tree within the counted keys, or says why not. */
async function purgeRoot(
  c: LoopbackGatewayClient,
  root: string,
  counted: ReadonlySet<string>,
  outcome: TrashPurgeOutcome,
): Promise<void> {
  if (!getTrashItem(CHAT_TRASH_TYPE, root)) {
    outcome.left.push(root);
    return;
  }
  const subtree = trashChatSubtreeKeys(root);
  const refuse = (error: string) => outcome.failed.push({ key: root, chats: subtree.length, error });
  // Trashed under it since the card: not in the count the operator said yes to.
  const uncounted = subtree.filter((key) => !counted.has(key));
  if (uncounted.length > 0) {
    refuse(`${uncounted.join(", ")} went into the Trash under it after the card, so its tree was kept`);
    return;
  }
  try {
    const live = await liveChatsUnder(c, root);
    if (live.length > 0) {
      refuse(`a chat not in the Trash is linked under it (${live.join(", ")}), so its tree was kept`);
      return;
    }
    await runDeleteOp(c, root, "permanent", counted);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    refuse(message.slice(0, 200));
  }
  outcome.deleted += subtree.filter((key) => !getTrashItem(CHAT_TRASH_TYPE, key)).length;
}

/**
 * Delete what the card counted, or nothing. Throws, with words for the card, when the Trash changed since it was
 * shown or when not one chat could be deleted; the card then stays open with the reason, and Delete again picks up
 * what a failed delete left (a file already gone reads as gone).
 */
export async function applyTrashPurgeRequest(
  change: TrashPurgeRequestChange,
  deps: TrashPurgeDeps = { withGateway: withLoopbackGateway },
): Promise<{ outcomeData: TrashPurgeOutcome }> {
  return await oneAtATime(async () => {
    const set = readTrashPurgeSet(trashPurgeScopeOf(change));
    const differs = changedSince(change, set);
    if (differs) {
      throw new Error(`Nothing was deleted: the Trash changed since this was asked (${differs}). Ask again.`);
    }
    const counted = new Set(set.keys);
    const outcome: TrashPurgeOutcome = { deleted: 0, failed: [], left: [] };
    await deps.withGateway(async (c) => {
      for (const root of set.roots) {
        await purgeRoot(c, root, counted, outcome);
      }
    });
    log.info(
      `evt=trash-purged scope=${change.scope} counted=${change.count} deleted=${outcome.deleted} failed=${outcome.failed.length} left=${outcome.left.length}`,
    );
    if (outcome.deleted === 0 && outcome.failed.length > 0) {
      throw new Error(
        `Nothing was fully deleted: ${outcome.failed[0].error}. The chats are still listed in the Trash, though some ` +
          "of their files may already be gone; Delete again finishes them, or No leaves them.",
      );
    }
    return { outcomeData: outcome };
  });
}
