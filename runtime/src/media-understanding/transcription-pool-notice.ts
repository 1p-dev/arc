/**
 * Tells the operator why a channel's voice messages are not transcribed when the account pool of their chat is the
 * reason: it can't be read, has transcription switched off, or holds no account that transcribes. A channel has nowhere
 * to say it (a Discord voice channel just stays silent), while the web chat tells its own person. Rung once for each
 * pool and reason, and again after a transcription in that pool worked in between.
 */

import { isRoutingStoreAvailable } from "../agents/routing/pool-fence-seen.js";
import {
  type AccountPool,
  isHardPoolFenceId,
  readAccountPool,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "../agents/routing/pools-store.js";
import { currentTurnUseScope } from "../agents/turn-use-scope.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../canon/account-pools-unreadable.js";
import type { PlayerOneConfig } from "../config/config.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { transcriptionPoolLack } from "./recording-transcriber.js";

const log = createSubsystemLogger("media-understanding/transcription-pool");

/** The notice last rung for each pool. */
const rung = new Map<string, string>();

/** Test seam: forget the notices rung. */
export function resetTranscriptionPoolNotices(): void {
  rung.clear();
}

async function notifyThroughInbox(message: string): Promise<unknown> {
  const { notifyOperator } = await import("../channels/operator/registry.js");
  return await notifyOperator({ message, source: { kind: "agent", agentId: "system" }, urgency: "normal" });
}

/** The operator's words: the turn can be an outsider's, so the refusal its person reads names no pool. */
function noticeFor(poolId: string): string {
  let pool: AccountPool | undefined;
  let readable = poolId !== UNREADABLE_ACCOUNT_POOL_ID && isRoutingStoreAvailable();
  try {
    pool = readable ? readAccountPool(poolId) : undefined;
  } catch {
    readable = false;
  }
  if (!pool) {
    if (readable) {
      return "Voice messages in chats whose account pool no longer exists are not being transcribed. Pick another pool for those chats.";
    }
    return `Voice messages are not being transcribed. ${ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL}`;
  }
  const chats = `Voice messages in chats on the account pool ${pool.name} are not being transcribed`;
  return pool.disabledKinds?.transcription === true
    ? `${chats}: Transcription is switched off in that pool. Switch it on there on the Accounts page (Admin → Accounts & Pools), or pick another pool for those chats.`
    : `${chats}: none of its accounts can transcribe. Add one that does to ${pool.name} on the Accounts page (Admin → Accounts & Pools), or pick another pool for those chats.`;
}

/**
 * Notes how a channel's transcription ended, in the turn it ran in: `transcribed`, or `refused` when no transcriber was
 * reached. A clip a transcriber heard nothing in, or failed on, is neither. Only a chat on a named pool is told of.
 * Never throws.
 */
export function noteTranscriptionOutcome(
  params: { cfg: PlayerOneConfig; outcome: "transcribed" | "refused" },
  notify: (message: string) => Promise<unknown> = notifyThroughInbox,
): void {
  const poolId = currentTurnUseScope()?.poolId;
  if (!poolId || !isHardPoolFenceId(poolId)) {
    return;
  }
  if (params.outcome === "transcribed") {
    rung.delete(poolId);
    return;
  }
  try {
    if (!transcriptionPoolLack(params.cfg)) {
      return;
    }
    const message = noticeFor(poolId);
    if (rung.get(poolId) === message) {
      return;
    }
    rung.set(poolId, message);
    log.warn(`evt=transcription_pool_lack pool=${poolId}`);
    notify(message).catch((error: unknown) => {
      // Rung again on the next message.
      rung.delete(poolId);
      log.warn(`evt=transcription_pool_notice_failed pool=${poolId} error=${formatErrorMessage(error)}`);
    });
  } catch (error) {
    log.warn(`evt=transcription_pool_notice_failed pool=${poolId} error=${formatErrorMessage(error)}`);
  }
}
