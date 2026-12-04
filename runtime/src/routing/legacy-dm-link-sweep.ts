import { listAgentEntries, resolveDefaultAgentId } from "../agents/agent-scope.js";
import { listDeliveryBindings } from "../config/bindings.js";
import type { PlayerOneConfig } from "../config/config.js";
import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import { resolveStateDir } from "../config/paths.js";
import { SessionStore } from "../config/sessions.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { dbGetMeta, dbSetMeta, sessionsDbReady } from "../config/sessions/sessions-db.js";
import { listSessionKeys, listSessionKeysMatching } from "../config/sessions/store.js";
import type { AgentDeliveryBinding } from "../config/types.js";
import { readLegacyDirectMarker } from "./legacy-dm-resume.js";
import { isMainChatSenderUnlinked } from "./main-chat-links.js";
import {
  buildAgentMainSessionKey,
  buildAgentPeerSessionKey,
  normalizeAgentId,
  normalizeMainKey,
} from "./session-key.js";

function legacySweepDoneMetaKey(): string {
  return `legacy_dm_link_sweep:v1:done:${resolveStateDir(process.env)}`;
}

function listDirectKeysWithPrefix(storePath: string, directPrefix: string): string[] {
  const normalizedPrefix = directPrefix.toLowerCase();
  const candidates = sessionsDbReady()
    ? listSessionKeysMatching(storePath, [`${normalizedPrefix}%`])
    : listSessionKeys(storePath);
  return candidates.filter((key) => key.toLowerCase().startsWith(normalizedPrefix));
}

export type LegacyLinkSweepSummary = {
  written: number;
  skipped: { agentId: string; reason: string }[];
  failed?: string;
};

/**
 * Turns an upgraded tenant's inferred legacy chat link into a recorded one, once.
 *
 * Before per-sender keys (#437) every direct message lived in the agent's main
 * session. The runtime probe keeps such a conversation working by re-deriving the
 * link from the main session's marker on every message, but an inferred link is
 * fragile and invisible: it is absent from `agents list-delivery`, an operator
 * cannot unlink it, and it silently stops resolving if the marker ever moves.
 *
 * This writes the same link down as an ordinary delivery binding. Afterwards the
 * conversation routes through the explicit-pin path like any other, and the probe
 * never has to fire for it again.
 *
 * Every gate below fails towards the new behaviour rather than towards a merge,
 * which is the rule for this whole area: when in doubt the sender gets their own
 * fresh session in the default Project, exactly as an unmigrated tenant would.
 */
export async function runLegacyDeliveryLinkSweep(params: {
  cfg: PlayerOneConfig;
  log?: (message: string) => void;
  /** The gateway's close (`gateway/boot-jobs.ts`): a sweep it stops rejects and writes nothing. */
  signal?: AbortSignal;
  /** Bypass the one-time done-marker when explicitly re-running the sweep. */
  force?: boolean;
}): Promise<LegacyLinkSweepSummary> {
  const summary: LegacyLinkSweepSummary = { written: 0, skipped: [] };
  const log = params.log ?? (() => {});
  const doneKey = legacySweepDoneMetaKey();
  if (!params.force && sessionsDbReady() && dbGetMeta(doneKey) !== undefined) {
    return summary;
  }
  try {
    const cfg = params.cfg;
    const { pinnedSessionKeys, pinnedPeers } = pinnedDeliveries(cfg);

    const agentIds = new Set<string>([resolveDefaultAgentId(cfg)]);
    for (const entry of listAgentEntries(cfg)) {
      if (entry?.id) {
        agentIds.add(entry.id);
      }
    }

    const additions: AgentDeliveryBinding[] = [];
    for (const rawAgentId of agentIds) {
      const agentId = normalizeAgentId(rawAgentId);
      const skip = (reason: string) => summary.skipped.push({ agentId, reason });
      const storePath = resolveStorePath(cfg.session?.store, { agentId });
      const mainSessionKey = buildAgentMainSessionKey({
        agentId,
        mainKey: normalizeMainKey(cfg.session?.mainKey),
      }).toLowerCase();

      const marker = readLegacyDirectMarker(SessionStore.get(storePath, mainSessionKey));
      if (!marker) {
        skip("main session has no legacy channel marker");
        continue;
      }
      if (pinnedSessionKeys.has(mainSessionKey)) {
        skip("main session already pinned");
        continue;
      }
      const peerKey = [marker.channel, marker.accountId, marker.peerId].join("\t");
      if (pinnedPeers.has(peerKey)) {
        skip("peer already pinned elsewhere");
        continue;
      }
      // The operator explicitly unlinked this sender. The marker outlives the binding,
      // so without this every boot would write the link straight back.
      if (isMainChatSenderUnlinked({ sessionKey: mainSessionKey, ...marker })) {
        skip("operator unlinked this peer from the main chat");
        continue;
      }

      // The split has already happened for this sender: their conversation lives in
      // their own session now, and moving it back is a merge, not a migration.
      const senderScopedKey = buildAgentPeerSessionKey({
        agentId,
        channel: marker.channel,
        accountId: marker.accountId,
        peerKind: "direct",
        peerId: marker.peerId,
      }).toLowerCase();
      if (SessionStore.get(storePath, senderScopedKey)) {
        skip("sender already has their own session");
        continue;
      }

      // Evidence that main was a shared multi-sender chat rather than this peer's.
      // The marker is last-write-wins and cannot prove sole ownership on its own, so
      // any other sender on the same channel and account is enough to decline: pinning
      // main would show this peer everyone else's history, which is the leak #437
      // closed.
      const directPrefix = `agent:${agentId}:${marker.channel}:${marker.accountId}:direct:`;
      const otherSenders = listDirectKeysWithPrefix(storePath, directPrefix);
      if (otherSenders.length > 0) {
        skip(`channel already has ${otherSenders.length} per-sender session(s)`);
        continue;
      }

      additions.push({
        type: "delivery",
        sessionKey: mainSessionKey,
        comment: "Recorded from the pre-#437 channel link by the legacy link sweep.",
        destination: {
          channel: marker.channel,
          ...(marker.accountId ? { accountId: marker.accountId } : {}),
          to: marker.peerId,
        },
      });
      pinnedSessionKeys.add(mainSessionKey);
      pinnedPeers.add(peerKey);
    }

    if (additions.length === 0) {
      if (sessionsDbReady()) {
        try {
          dbSetMeta(doneKey, JSON.stringify({ doneAt: new Date().toISOString(), written: 0 }));
        } catch {
          // Best-effort marker write.
        }
      }
      return summary;
    }

    // One mutation of the fresh config under the config lock for the whole sweep,
    // so a writer that commits meanwhile is neither lost nor refuses the sweep. A
    // link pinned in the meantime is dropped from the additions rather than
    // written twice.
    let written: AgentDeliveryBinding[] = [];
    await mutateConfigFile(
      (fresh) => {
        const config = fresh as PlayerOneConfig;
        const pinned = pinnedDeliveries(config);
        written = additions.filter(
          (addition) =>
            !pinned.pinnedSessionKeys.has(addition.sessionKey.trim().toLowerCase()) &&
            !pinned.pinnedPeers.has(deliveryPeerKey(addition)),
        );
        if (written.length === 0) {
          return SKIP_WRITE;
        }
        config.bindings = [...(config.bindings ?? []), ...written];
        return true;
      },
      { label: "legacy-link-sweep", signal: params.signal },
    );
    summary.written = written.length;
    for (const addition of written) {
      log(
        `[legacy-link-sweep] linked ${addition.sessionKey} -> ${addition.destination.channel}:${addition.destination.to}`,
      );
    }
    if (sessionsDbReady()) {
      try {
        dbSetMeta(doneKey, JSON.stringify({ doneAt: new Date().toISOString(), written: summary.written }));
      } catch {
        // Best-effort marker write.
      }
    }
    return summary;
  } catch (error) {
    if (params.signal?.aborted) {
      throw error;
    }
    // Continuity is a convenience; the probe still covers these conversations at
    // runtime and an unlinked sender simply gets a fresh session. Nothing here is
    // worth failing a runtime boot for.
    summary.failed = String(error);
    log(`[legacy-link-sweep] skipped: ${summary.failed}`);
    return summary;
  }
}

/** The peer a delivery binding names, in the form the sweep compares. */
function deliveryPeerKey(binding: AgentDeliveryBinding): string {
  return [
    (binding.destination.channel ?? "").trim().toLowerCase(),
    (binding.destination.accountId ?? "").trim().toLowerCase(),
    (binding.destination.to ?? "").trim().toLowerCase(),
  ].join("\t");
}

/** The main sessions and peers a config's delivery bindings already pin. */
function pinnedDeliveries(cfg: PlayerOneConfig): { pinnedSessionKeys: Set<string>; pinnedPeers: Set<string> } {
  const existing = listDeliveryBindings(cfg);
  return {
    pinnedSessionKeys: new Set(existing.map((b) => b.sessionKey.trim().toLowerCase())),
    pinnedPeers: new Set(existing.map(deliveryPeerKey)),
  };
}
