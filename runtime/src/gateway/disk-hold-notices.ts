import { askOperator, cancelOperatorRequest, type OperatorRequestSource } from "../channels/operator/registry.js";
import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { onResourceDiskAlert, type ResourceDiskAlertEvent } from "../infra/resource-monitor.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  onTurnHoldCleared,
  onTurnHeld,
  type TurnHold,
  type TurnHoldClearedEvent,
  type TurnHeldEvent,
} from "../process/turn-budget.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import { loadSessionEntry } from "./session-utils.js";
import { appendSystemEntryInSessionLane } from "./system-entry.js";

const log = createSubsystemLogger("resource-monitor");
const OPERATOR_SOURCE: OperatorRequestSource = { kind: "agent", agentId: "system" };
const MAX_TRACKED_EPISODES = 64;

type DiskHoldKey = "disk-critical" | "disk-safeguard";

function isDiskHoldKey(key: string): key is DiskHoldKey {
  return key === "disk-critical" || key === "disk-safeguard";
}

function holdPhrase(key: DiskHoldKey): string {
  return key === "disk-safeguard" ? "the low-disk safeguard is active" : "the disk is critically full";
}

function targetDisplayName(sessionKey: string, entry: SessionEntry | undefined): string {
  const display = entry?.displayName?.trim();
  if (display) {
    return display;
  }
  const label = entry?.label?.trim();
  if (label) {
    return label;
  }
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  return agentId ? `agent ${agentId}` : "a background session";
}

function formatWaiterNotice(targetName: string, hold: TurnHold & { key: DiskHoldKey }): string {
  return (
    `Turn for ${targetName} is paused because ${holdPhrase(hold.key)}. ` +
    "It is queued and will run once disk space is freed."
  );
}

function formatOperatorHoldNotice(targetName: string | undefined, hold: TurnHold & { key: DiskHoldKey }): string {
  const waitingNote = targetName ? ` First held session: ${targetName}.` : "";
  return (
    `Background turns are paused because ${holdPhrase(hold.key)}.${waitingNote} ` +
    "Interactive chat keeps running; free disk space so queued turns can resume."
  );
}

async function defaultNotifyOperator(message: string): Promise<void> {
  const result = await askOperator({
    question: message,
    source: OPERATOR_SOURCE,
    urgency: "urgent",
    reason: "Background turns are paused because disk space is critically low.",
    expectReply: false,
  });
  await cancelOperatorRequest({ requestId: result.requestId, reason: "notify_only" });
}

function trimSet<T>(set: Set<T>, max: number): void {
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) {
      return;
    }
    set.delete(oldest);
  }
}

function trimMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      return;
    }
    map.delete(oldest);
  }
}

/**
 * Event-driven notices when background turns are held for disk (`disk-critical`
 * or `disk-safeguard`): tells the queued sender, the held session's immediate
 * lead, and the operator's main chat + operator channel once per hold episode.
 *
 * Uses passive `resource-pressure` entries through `appendSystemEntryInSessionLane`
 * (`allowWhileDraining: true`) so nothing blocks synchronously inside the turn
 * budget, and notifying a background sender/lead never starts another turn that
 * would itself block on the same hold. Zero polling, zero full scans.
 */
export function installDiskHoldNotices(deps?: {
  append?: typeof appendSystemEntryInSessionLane;
  notifyOperator?: (message: string) => Promise<void>;
  resolveMainSessionKey?: () => string;
  loadSessionEntry?: (sessionKey: string) => { entry?: SessionEntry };
}): () => void {
  const append = deps?.append ?? appendSystemEntryInSessionLane;
  const notifyOperator = deps?.notifyOperator ?? defaultNotifyOperator;
  const resolveMainSessionKey = deps?.resolveMainSessionKey ?? resolveMainSessionKeyFromConfig;
  const readEntry = deps?.loadSessionEntry ?? loadSessionEntry;

  // True when `onResourceDiskAlert` already delivered a critical disk alert for
  // the current `disk-critical` hold stretch, cleared when that hold lifts so a
  // later re-entry without a fresh alert still alerts the operator once.
  let diskAlertCoveredCurrentCritical = false;
  const operatorAlertedEpisodes = new Set<number>();
  const episodesWithHeldTurns = new Set<number>();
  const notifiedWaitersByEpisode = new Map<number, Set<string>>();

  const writePassiveNotice = (params: {
    sessionKey: string;
    severity: "info" | "warn" | "error";
    text: string;
    idempotencyKey: string;
    data: Record<string, unknown>;
    context: string;
  }): void => {
    try {
      const result = append(
        {
          sessionKey: params.sessionKey,
          type: "resource-pressure",
          severity: params.severity,
          text: params.text,
          rollupKey: "resource:disk-hold",
          idempotencyKey: params.idempotencyKey,
          data: params.data,
        },
        { allowWhileDraining: true },
      );
      void result
        .then((settled) => {
          if (!settled.ok) {
            log.warn(`${params.context} not written: ${settled.error ?? "unknown"}`);
          }
        })
        .catch((err: unknown) => {
          log.warn(`${params.context} failed: ${String(err)}`);
        });
    } catch (err) {
      log.warn(`${params.context} failed: ${String(err)}`);
    }
  };

  const unsubDiskAlert = onResourceDiskAlert((event: ResourceDiskAlertEvent) => {
    if (event.action.level === "critical" && (event.action.kind === "open-chat" || event.action.kind === "notify")) {
      diskAlertCoveredCurrentCritical = true;
    } else if (event.action.kind === "recovered") {
      diskAlertCoveredCurrentCritical = false;
    }
  });

  const unsubHeld = onTurnHeld((event: TurnHeldEvent) => {
    if (!isDiskHoldKey(event.hold.key)) {
      return;
    }
    const hold: TurnHold & { key: DiskHoldKey } = { ...event.hold, key: event.hold.key };
    const episodeId = hold.episodeId;
    episodesWithHeldTurns.add(episodeId);
    trimSet(episodesWithHeldTurns, MAX_TRACKED_EPISODES);

    const targetKey = event.sessionKey?.trim() || undefined;
    let targetEntry: SessionEntry | undefined;
    if (targetKey) {
      try {
        targetEntry = readEntry(targetKey).entry;
      } catch (err) {
        log.warn(`disk hold target lookup failed: ${String(err)}`);
      }
    }
    const targetName = targetKey ? targetDisplayName(targetKey, targetEntry) : undefined;
    const leadKey = targetEntry ? leadKeyOf(targetEntry)?.trim() || undefined : undefined;
    const senderKey = event.senderSessionKey?.trim() || undefined;

    let mainKey: string | undefined;
    try {
      mainKey = resolveMainSessionKey()?.trim() || undefined;
    } catch (err) {
      log.warn(`disk hold main session resolve failed: ${String(err)}`);
    }

    let sentForEpisode = notifiedWaitersByEpisode.get(episodeId);
    if (!sentForEpisode) {
      sentForEpisode = new Set<string>();
      notifiedWaitersByEpisode.set(episodeId, sentForEpisode);
      trimMap(notifiedWaitersByEpisode, MAX_TRACKED_EPISODES);
    }

    // Notify sender and immediate lead (deduped if they are the same session,
    // and never duplicating back onto the held session itself).
    const recipients: string[] = [];
    if (senderKey && senderKey !== targetKey) {
      recipients.push(senderKey);
    }
    if (leadKey && leadKey !== targetKey && leadKey !== senderKey) {
      recipients.push(leadKey);
    }
    const targetToken = targetKey ?? event.runId ?? "unknown";
    if (targetName) {
      for (const recipient of recipients) {
        const dedupeKey = `${recipient}\0${targetToken}`;
        if (sentForEpisode.has(dedupeKey)) {
          continue;
        }
        sentForEpisode.add(dedupeKey);
        writePassiveNotice({
          sessionKey: recipient,
          severity: "warn",
          text: formatWaiterNotice(targetName, hold),
          idempotencyKey: `disk-hold:${hold.key}:${episodeId}:${recipient}:${targetToken}`,
          data: {
            kind: "disk-hold",
            holdKey: hold.key,
            episodeId,
            targetSessionKey: targetKey,
            targetName,
            ...(event.runId ? { runId: event.runId } : {}),
          },
          context: "disk hold waiter notice",
        });
      }
    }

    // Operator notice: once per hold episode when the disk alert path did not
    // already alert for this critical episode (e.g. high -> critical re-entry
    // within cooldown, alerts.enabled=false, or disk-safeguard).
    const alreadyCoveredByDiskAlert = hold.key === "disk-critical" && diskAlertCoveredCurrentCritical;
    if (!alreadyCoveredByDiskAlert && !operatorAlertedEpisodes.has(episodeId)) {
      operatorAlertedEpisodes.add(episodeId);
      trimSet(operatorAlertedEpisodes, MAX_TRACKED_EPISODES);
      const operatorText = formatOperatorHoldNotice(targetName, hold);
      if (mainKey && !recipients.includes(mainKey)) {
        writePassiveNotice({
          sessionKey: mainKey,
          severity: "error",
          text: operatorText,
          idempotencyKey: `disk-hold-operator:${hold.key}:${episodeId}`,
          data: {
            kind: "disk-hold",
            holdKey: hold.key,
            episodeId,
            ...(targetKey ? { targetSessionKey: targetKey } : {}),
            ...(targetName ? { targetName } : {}),
          },
          context: "disk hold operator notice",
        });
      }
      void Promise.resolve()
        .then(() => notifyOperator(operatorText))
        .catch((err: unknown) => {
          log.warn(`disk hold operator channel notify failed: ${String(err)}`);
        });
    }
  });

  const unsubCleared = onTurnHoldCleared((event: TurnHoldClearedEvent) => {
    if (!isDiskHoldKey(event.hold.key)) {
      return;
    }
    const episodeId = event.hold.episodeId;
    if (event.hold.key === "disk-critical") {
      diskAlertCoveredCurrentCritical = false;
    }
    const hadAlertOrHold = operatorAlertedEpisodes.delete(episodeId) || episodesWithHeldTurns.delete(episodeId);
    notifiedWaitersByEpisode.delete(episodeId);
    if (!hadAlertOrHold) {
      return;
    }
    let mainKey: string | undefined;
    try {
      mainKey = resolveMainSessionKey()?.trim() || undefined;
    } catch (err) {
      log.warn(`disk hold clear main session resolve failed: ${String(err)}`);
    }
    if (!mainKey) {
      return;
    }
    writePassiveNotice({
      sessionKey: mainKey,
      severity: "info",
      text: "Disk hold cleared; paused background turns resumed.",
      idempotencyKey: `disk-hold-cleared:${event.hold.key}:${episodeId}`,
      data: {
        kind: "disk-hold-cleared",
        holdKey: event.hold.key,
        episodeId,
      },
      context: "disk hold clear notice",
    });
  });

  return () => {
    unsubDiskAlert();
    unsubHeld();
    unsubCleared();
  };
}
