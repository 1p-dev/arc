import { listAgentEntries, resolveDefaultAgentId } from "../agents/agent-scope.js";
import { listDeliveryBindings } from "../config/bindings.js";
import { type EasyConfig, readConfigFileSnapshotForWrite, writeConfigFile } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import type { AgentDeliveryBinding } from "../config/types.js";
import { readLegacyDirectMarker } from "./legacy-dm-resume.js";
import { recordMainChatLinks, wasMainChatLinkRemoved } from "./main-chat-links.js";
import {
  buildAgentMainSessionKey,
  buildAgentPeerSessionKey,
  normalizeAgentId,
  normalizeMainKey,
} from "./session-key.js";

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
  cfg: EasyConfig;
  log?: (message: string) => void;
}): Promise<LegacyLinkSweepSummary> {
  const summary: LegacyLinkSweepSummary = { written: 0, skipped: [] };
  const log = params.log ?? (() => {});
  try {
    const cfg = params.cfg;
    const existing = listDeliveryBindings(cfg);
    const pinnedSessionKeys = new Set(existing.map((b) => b.sessionKey.trim().toLowerCase()));
    const pinnedPeers = new Set(
      existing.map((b) =>
        [
          (b.destination.channel ?? "").trim().toLowerCase(),
          (b.destination.accountId ?? "").trim().toLowerCase(),
          (b.destination.to ?? "").trim().toLowerCase(),
        ].join("\t"),
      ),
    );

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
      // The operator removed this exact link. The marker outlives the binding, so
      // without this every boot would write the link straight back.
      if (wasMainChatLinkRemoved(cfg, { sessionKey: mainSessionKey, ...marker })) {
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
      const otherSenders = SessionStore.list(storePath).filter((row) =>
        row.sessionKey.toLowerCase().startsWith(directPrefix),
      );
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
      return summary;
    }

    // One compare-and-swap for the whole sweep, against a baseline read here rather
    // than the config handed in, so a concurrent writer is detected instead of lost.
    const { snapshot, writeOptions } = await readConfigFileSnapshotForWrite();
    if (!snapshot.valid) {
      summary.failed = "config invalid; left untouched";
      log(`[legacy-link-sweep] ${summary.failed}`);
      return summary;
    }
    const next = structuredClone(snapshot.resolved);
    next.bindings = [...(next.bindings ?? []), ...additions];
    await writeConfigFile(next, writeOptions);
    summary.written = additions.length;
    // Remember the links now rather than on the reload this write causes, so one
    // removed before that reload (or with reloads off) is still known as an unlink.
    recordMainChatLinks(next);
    for (const addition of additions) {
      log(
        `[legacy-link-sweep] linked ${addition.sessionKey} -> ${addition.destination.channel}:${addition.destination.to}`,
      );
    }
    return summary;
  } catch (error) {
    // Continuity is a convenience; the probe still covers these conversations at
    // runtime and an unlinked sender simply gets a fresh session. Nothing here is
    // worth failing a runtime boot for.
    summary.failed = String(error);
    log(`[legacy-link-sweep] skipped: ${summary.failed}`);
    return summary;
  }
}
