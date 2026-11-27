import { listDeliveryBindings } from "../config/bindings.js";
import { type PlayerOneConfig, isConfigWriteConflictError, readConfigFileSnapshotForWrite } from "../config/config.js";
import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import { SessionStore } from "../config/sessions.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import type { AgentBinding, AgentDeliveryBinding } from "../config/types.js";
import { readLegacyDirectMarker } from "./legacy-dm-resume.js";
import {
  forgetMainChatUnlinks,
  isAgentMainChatKey,
  mainChatLinkFromBinding,
  mainChatLinkKey,
  type MainChatLink,
  recordMainChatUnlinks,
} from "./main-chat-links.js";
import { parseAgentSessionKey } from "./session-key.js";

/**
 * The explicit unlink: removing a chat's delivery binding on purpose, through
 * `agents unpin-delivery` or the `config.delivery.unpin` RPC. On an agent's main chat
 * it also records the sender as unlinked (`main-chat-links.ts`), so the legacy
 * continuity that heals a binding dropped by a plain config write leaves them in
 * their own chat. A main chat with no binding can still be unlinked from the sender
 * its last channel record names, which is how a tenant the legacy sweep declined to
 * pin stops sharing the main chat too.
 */

export type DeliveryUnpinOutcome =
  | { status: "invalid-config" }
  | { status: "conflict"; sessionKey: string }
  | { status: "none"; sessionKey: string }
  | { status: "unpinned"; sessionKey: string; removed: AgentDeliveryBinding[]; unlinked: MainChatLink[] };

function normalizeSessionKey(value: string): string {
  return value.trim().toLowerCase();
}

function readMainChatRecordLink(cfg: PlayerOneConfig, sessionKey: string): MainChatLink | null {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (!agentId) {
    return null;
  }
  const marker = readLegacyDirectMarker(
    SessionStore.get(resolveStorePath(cfg.session?.store, { agentId }), sessionKey),
  );
  return marker ? { sessionKey, ...marker } : null;
}

/**
 * What removing `sessionKey`'s delivery bindings does: the bindings left, the ones
 * removed, and the senders that become unlinked from a main chat. Reads the session
 * store only for a main chat that has no binding.
 */
export function planDeliveryUnpin(
  cfg: PlayerOneConfig,
  rawSessionKey: string,
): { remaining: AgentBinding[]; removed: AgentDeliveryBinding[]; unlinks: MainChatLink[] } {
  const sessionKey = normalizeSessionKey(rawSessionKey);
  const bindings = cfg.bindings ?? [];
  const removed = listDeliveryBindings(cfg).filter((binding) => normalizeSessionKey(binding.sessionKey) === sessionKey);
  const remaining = bindings.filter(
    (binding) => binding.type !== "delivery" || normalizeSessionKey(binding.sessionKey) !== sessionKey,
  );
  const unlinks = removed
    .map((binding) => mainChatLinkFromBinding(cfg, binding))
    .filter((link): link is MainChatLink => link !== null);
  if (removed.length === 0 && isAgentMainChatKey(cfg, sessionKey)) {
    const recordLink = readMainChatRecordLink(cfg, sessionKey);
    if (recordLink) {
      unlinks.push(recordLink);
    }
  }
  return { remaining, removed, unlinks };
}

/**
 * What pinning `binding` changes for main-chat unlinks: a replaced binding's sender is
 * unlinked, and the newly pinned sender is linked again.
 */
export function planDeliveryRepin(
  cfg: PlayerOneConfig,
  binding: AgentDeliveryBinding,
): { unlinks: MainChatLink[]; relinks: MainChatLink[] } {
  const next = mainChatLinkFromBinding(cfg, binding);
  if (!next) {
    return { unlinks: [], relinks: [] };
  }
  const nextKey = mainChatLinkKey(next);
  const unlinks = listDeliveryBindings(cfg)
    .filter((existing) => normalizeSessionKey(existing.sessionKey) === next.sessionKey)
    .map((existing) => mainChatLinkFromBinding(cfg, existing))
    .filter((link): link is MainChatLink => link !== null && mainChatLinkKey(link) !== nextKey);
  return { unlinks, relinks: [next] };
}

const UNPIN_DELIVERY_WRITER_LABEL = "routing/main-chat-unlink";

/**
 * Removes `sessionKey`'s delivery bindings and records the senders that leaves
 * unlinked from a main chat. The unlink is recorded before the config write, so no
 * message can slip back into the main chat in between, and taken back if the write
 * does not happen. `afterUnlink` runs once the unlink stands; the runtime passes one
 * that clears the main chat's record at once, while the CLI leaves that to the
 * runtime's next reload or boot.
 */
export async function unpinDelivery(params: {
  sessionKey: string;
  now?: number;
  afterUnlink?: (cfg: PlayerOneConfig, unlinked: MainChatLink[]) => Promise<void>;
}): Promise<DeliveryUnpinOutcome> {
  const sessionKey = normalizeSessionKey(params.sessionKey);
  // Pre-check validity before taking the lock so an unparseable or schema-invalid
  // config answers `invalid-config` without writing or touching the unlink ledger.
  // The actual read and write happen on the fresh locked config inside `mutateConfigFile`.
  const precheck = await readConfigFileSnapshotForWrite();
  if (!precheck.snapshot.valid) {
    return { status: "invalid-config" };
  }

  let recordedUnlinks: MainChatLink[] = [];
  let committed: { cfg: PlayerOneConfig; removed: AgentDeliveryBinding[]; unlinked: MainChatLink[] } | null = null;
  try {
    await mutateConfigFile(
      (config) => {
        if (recordedUnlinks.length > 0) {
          // A prior attempt lost an out-of-lock CAS and is retrying against a fresh read;
          // revert its tentative unlink entries before re-planning against the fresh config.
          forgetMainChatUnlinks(recordedUnlinks);
          recordedUnlinks = [];
        }
        const freshCfg = config as PlayerOneConfig;
        const plan = planDeliveryUnpin(freshCfg, sessionKey);
        if (plan.removed.length === 0 && plan.unlinks.length === 0) {
          committed = null;
          return SKIP_WRITE;
        }
        recordedUnlinks = recordMainChatUnlinks(plan.unlinks, params.now);
        if (plan.removed.length === 0) {
          committed = { cfg: structuredClone(freshCfg), removed: [], unlinked: plan.unlinks };
          return SKIP_WRITE;
        }
        config.bindings = plan.remaining;
        committed = { cfg: structuredClone(freshCfg), removed: plan.removed, unlinked: plan.unlinks };
        return true;
      },
      { label: UNPIN_DELIVERY_WRITER_LABEL },
    );
  } catch (error) {
    if ((error as { persisted?: unknown } | null)?.persisted !== true) {
      forgetMainChatUnlinks(recordedUnlinks);
    }
    if (isConfigWriteConflictError(error)) {
      return { status: "conflict", sessionKey };
    }
    throw error;
  }

  const outcome = committed as {
    cfg: PlayerOneConfig;
    removed: AgentDeliveryBinding[];
    unlinked: MainChatLink[];
  } | null;
  if (!outcome) {
    return { status: "none", sessionKey };
  }
  if (params.afterUnlink && outcome.unlinked.length > 0) {
    await params.afterUnlink(outcome.cfg, outcome.unlinked);
  }
  return { status: "unpinned", sessionKey, removed: outcome.removed, unlinked: outcome.unlinked };
}
