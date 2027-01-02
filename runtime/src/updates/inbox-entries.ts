/**
 * Owner Inbox entries for pending self-hosted Arc version and model list updates.
 *
 * Writes at most one unread, information-only Inbox entry per pending version or
 * model list when self-hosted and set to "Tell me first" (`notify`). Withdraws
 * open entries only on positive evidence and records the highest announced
 * version and revision in `player_one_meta`.
 */

import { askOperator, cancelOperatorRequest, markOperatorNoticesRead } from "../channels/operator/registry.js";
import { compareSemverStrings } from "../infra/update-check.js";
import { WEB_UI_NOTIFICATION_CHANNEL_ID } from "../notifications/web-ui.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getOrchestrationDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import type { PendingArcInfo, PendingModelsInfo } from "./latest-feed.js";
import type { InboxNotice } from "./notices-feed.js";
import type { UpdatesInstallKind, UpdatesLogger, UpdatesStatusSnapshot } from "./update-coordinator.js";

export const ARC_VERSION_INBOX_SOURCE_ID = "arc-update-version" as const;
export const MODELS_INBOX_SOURCE_ID = "arc-update-models" as const;
export const INBOX_NOTICE_SOURCE_ID = "arc-notice" as const;
export const ARC_VERSION_ANNOUNCED_META_KEY = "updates_inbox_announced_arc_version" as const;
export const MODELS_ANNOUNCED_META_KEY = "updates_inbox_announced_models_revision" as const;
export const INBOX_NOTICE_DELIVERED_META_PREFIX = "updates_inbox_notice_delivered:" as const;

const UPDATES_SETTINGS_LINK = "[Admin, Runtime, Updates](/admin/gateway#updates)";
const DEV_VERSION_RE = /-dev(?:[.-]|$)/i;
const MARKDOWN_SPECIAL_RE = /[\\`*_{}[\]()#+\-.!~|:/'"=@$%^?]/g;

type DesiredEntry = { markValue: string; question: string; context: string };

export type UpdateInboxEntriesSync = ((status: UpdatesStatusSnapshot) => Promise<void>) & {
  flush: () => Promise<void>;
};
export type InboxNoticesPayload = { notices: readonly InboxNotice[]; isHosted: boolean; nowMs?: number };
export type InboxNoticesDelivery = ((p: InboxNoticesPayload) => Promise<void>) & { flush: () => Promise<void> };

const formatVersionPlain = (version: string): string => version.trim().replace(/^v/i, "");
const isRealVersion = (plain: string): boolean => Boolean(plain && plain !== "0.0.0" && !DEV_VERSION_RE.test(plain));
const semverLte = (a: string, b: string): boolean => a === b || (compareSemverStrings(a, b) ?? 1) <= 0;
const parsePosInt = (raw: string | undefined): number | null => {
  const n = raw && /^\d+$/.test(raw) ? Number(raw) : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

const UPSERT_META_SQL =
  "INSERT INTO player_one_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value";

const readMeta = (key: string): string | undefined => {
  const row = getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as
    | { value?: string }
    | undefined;
  return typeof row?.value === "string" && row.value.trim() ? row.value.trim() : undefined;
};

const writeMeta = (key: string, value: string): void => {
  getPlayerOneDb().prepare(UPSERT_META_SQL).run(key, value);
};

/** Formats a feed summary as one sentence with no long dash and no double full stop. */
export function cleanSummarySentence(summary: string | null | undefined): string | null {
  if (!summary) {
    return null;
  }
  const normalized = summary
    .trim()
    .replace(/\s*\u2014\s*/g, ": ")
    .replace(/\.+$/, "")
    .trim();
  if (!normalized) {
    return null;
  }
  return /[.!?]$/.test(normalized) ? normalized : `${normalized}.`;
}

export function buildArcVersionInboxEntry(params: {
  currentVersion: string;
  pendingArc: Pick<PendingArcInfo, "version" | "summary">;
  installKind: Exclude<UpdatesInstallKind, "hosted">;
}): { question: string; context: string } {
  const summary = cleanSummarySentence(params.pendingArc.summary);
  const tail =
    params.installKind === "compose"
      ? `The command to update is under ${UPDATES_SETTINGS_LINK}.`
      : `Update this installation the way you installed it. Details are under ${UPDATES_SETTINGS_LINK}.`;
  return {
    question: `Arc ${formatVersionPlain(params.pendingArc.version)} is out`,
    context: [`You're running ${formatVersionPlain(params.currentVersion)}.`, ...(summary ? [summary] : []), tail].join(
      " ",
    ),
  };
}

export function buildModelsInboxEntry(pendingModels: Pick<PendingModelsInfo, "summary">): {
  question: string;
  context: string;
} {
  const summary = cleanSummarySentence(pendingModels.summary);
  const tail = `Nothing changes until you apply it. Review it under ${UPDATES_SETTINGS_LINK}.`;
  return {
    question: "A new model list is ready",
    context: [...(summary ? [summary] : []), tail].join(" "),
  };
}

function findOpenEntriesByPrefix(prefix: string): Array<{ id: string; dedupeKey: string }> {
  const upper = `${prefix.slice(0, -1)};`;
  return getOrchestrationDb()
    .prepare(
      "SELECT id, dedupeKey FROM operator_requests " +
        "WHERE status = 'pending' AND dedupeKey IS NOT NULL AND dedupeKey >= ? AND dedupeKey < ?",
    )
    .all(...sqlParams(prefix, upper)) as Array<{ id: string; dedupeKey: string }>;
}

async function reconcileKind(params: {
  sourceId: typeof ARC_VERSION_INBOX_SOURCE_ID | typeof MODELS_INBOX_SOURCE_ID;
  metaKey: string;
  desired: DesiredEntry | null;
  withdrawReason: (entryValue: string) => "resolved" | "superseded" | null;
  alreadyAnnounced: (announced: string | undefined) => boolean;
}): Promise<void> {
  const prefix = `${params.sourceId}:`;
  const desiredKey = params.desired ? `${prefix}${params.desired.markValue}` : null;
  let matchingOpen = false;
  for (const row of findOpenEntriesByPrefix(prefix)) {
    if (desiredKey && row.dedupeKey === desiredKey) {
      matchingOpen = true;
      continue;
    }
    const reason = params.withdrawReason(row.dedupeKey.slice(prefix.length));
    if (reason) {
      await cancelOperatorRequest({ requestId: row.id, reason, notifyReplyTarget: false });
    }
  }
  if (!params.desired || !desiredKey || params.alreadyAnnounced(readMeta(params.metaKey))) {
    return;
  }
  if (matchingOpen) {
    writeMeta(params.metaKey, params.desired.markValue);
    return;
  }
  const asked = await askOperator({
    question: params.desired.question,
    context: params.desired.context,
    source: { kind: "system", id: params.sourceId, label: "Arc", installationWide: true },
    expectReply: false,
    channels: [WEB_UI_NOTIFICATION_CHANNEL_ID],
    dedupeKey: desiredKey,
  });
  if (!asked.deduplicated) {
    markOperatorNoticesRead([asked.requestId], { unread: true });
  }
  writeMeta(params.metaKey, params.desired.markValue);
}

/** Projects a verified updates status snapshot into owner Inbox entries without fetching anything. */
export async function syncUpdateInboxEntries(status: UpdatesStatusSnapshot): Promise<void> {
  const isHosted = status.isHosted || status.installKind === "hosted";
  const arcOff = !status.needsChoice && status.policy.arc !== "notify";
  const modelsOff = status.policy.modelsLockedByEnv || (!status.needsChoice && status.policy.models !== "notify");
  const currentArc = formatVersionPlain(status.currentArcVersion);
  const nextArc =
    !isHosted && !status.needsChoice && !arcOff && status.pendingArc
      ? formatVersionPlain(status.pendingArc.version)
      : null;
  const nextRev =
    !isHosted && !status.needsChoice && !modelsOff && status.pendingModels ? status.pendingModels.revision : null;

  await reconcileKind({
    sourceId: ARC_VERSION_INBOX_SOURCE_ID,
    metaKey: ARC_VERSION_ANNOUNCED_META_KEY,
    desired:
      nextArc && status.installKind !== "hosted" && status.pendingArc
        ? {
            markValue: nextArc,
            ...buildArcVersionInboxEntry({
              currentVersion: status.currentArcVersion,
              pendingArc: status.pendingArc,
              installKind: status.installKind,
            }),
          }
        : null,
    withdrawReason: (entry) =>
      isHosted || arcOff || (isRealVersion(currentArc) && semverLte(entry, currentArc))
        ? "resolved"
        : nextArc && entry !== nextArc && semverLte(entry, nextArc)
          ? "superseded"
          : null,
    alreadyAnnounced: (announced) => Boolean(announced && nextArc && semverLte(nextArc, announced)),
  });

  await reconcileKind({
    sourceId: MODELS_INBOX_SOURCE_ID,
    metaKey: MODELS_ANNOUNCED_META_KEY,
    desired:
      nextRev !== null && status.pendingModels
        ? { markValue: String(nextRev), ...buildModelsInboxEntry(status.pendingModels) }
        : null,
    withdrawReason: (raw) => {
      const rev = parsePosInt(raw);
      return isHosted || modelsOff || (rev !== null && status.currentModelsRevision >= rev)
        ? "resolved"
        : nextRev !== null && rev !== null && nextRev > rev
          ? "superseded"
          : null;
    },
    alreadyAnnounced: (announced) => nextRev !== null && (parsePosInt(announced) ?? 0) >= nextRev,
  });
}

/** Serialized, fail-safe Inbox sync callback for the updates coordinator. */
export function createUpdateInboxEntriesSync(options: { log?: UpdatesLogger } = {}): UpdateInboxEntriesSync {
  let queue: Promise<void> = Promise.resolve();
  const sync = ((status: UpdatesStatusSnapshot): Promise<void> => {
    const run = queue.then(async () => {
      try {
        await syncUpdateInboxEntries(status);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        options.log?.warn(`[updates] could not sync Inbox entries: ${detail}`);
      }
    });
    queue = run;
    return run;
  }) as UpdateInboxEntriesSync;
  sync.flush = () => queue;
  return sync;
}

export function readInstallationCreatedAtMs(): number | null {
  const row = getPlayerOneDb().prepare("SELECT created_at FROM projects WHERE id = ?").get(DEFAULT_PROJECT_ID) as
    | { created_at?: unknown }
    | undefined;
  const ms = typeof row?.created_at === "string" ? Date.parse(row.created_at.trim()) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

export function escapePlainTextForInboxMarkdown(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/^[ \t]+/gm, (indent) => indent.replace(/\t/g, "  ").replace(/ /g, "\u00A0"))
    .replace(MARKDOWN_SPECIAL_RE, "\\$&")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function formatNoticeContext(notice: Pick<InboxNotice, "text" | "links">): string {
  const body = escapePlainTextForInboxMarkdown(notice.text);
  const encodeHref = (u: string) => u.replace(/[()<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const links = notice.links.map((l) => `[${escapePlainTextForInboxMarkdown(l.label)}](${encodeHref(l.url)})`);
  return links.length === 0 ? body : `${body}\n\n${links.join("\n")}`;
}

type DeliverNoticesOptions = { installedAtMs?: () => number | null; log?: UpdatesLogger; raise?: typeof askOperator };

/** Delivers eligible notices once per id into the owner's Inbox (decoupled from the feed file reader). */
export async function deliverInboxNotices(params: InboxNoticesPayload & DeliverNoticesOptions): Promise<string[]> {
  if (params.notices.length === 0) {
    return [];
  }
  const installedAtMs = (params.installedAtMs ?? readInstallationCreatedAtMs)();
  if (installedAtMs === null) {
    params.log?.warn("[updates] skipping notices: installation setup timestamp unavailable");
    return [];
  }
  const nowMs = params.nowMs ?? Date.now();
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const raise = params.raise ?? askOperator;
  const delivered: string[] = [];
  for (const notice of params.notices) {
    const audienceOk = notice.audience === "all" || notice.audience === (params.isHosted ? "hosted" : "self-hosted");
    const metaKey = `${INBOX_NOTICE_DELIVERED_META_PREFIX}${notice.id}`;
    if (
      !audienceOk ||
      !(Date.parse(notice.publishedAt) >= installedAtMs) ||
      todayUtc > notice.lastDay ||
      readMeta(metaKey)
    ) {
      continue;
    }
    try {
      const asked = await raise({
        question: notice.title,
        tagline: notice.line,
        context: formatNoticeContext(notice),
        literalText: true,
        source: { kind: "system", id: INBOX_NOTICE_SOURCE_ID, label: "Arc", installationWide: true },
        expectReply: false,
        channels: [WEB_UI_NOTIFICATION_CHANNEL_ID],
        dedupeKey: `${INBOX_NOTICE_SOURCE_ID}:${notice.id}`,
      });
      if (!asked.deduplicated) {
        markOperatorNoticesRead([asked.requestId], { unread: true });
      }
      writeMeta(metaKey, new Date(nowMs).toISOString());
      delivered.push(notice.id);
    } catch (err) {
      params.log?.warn(`[updates] could not deliver Inbox notice ${notice.id}: ${String(err)}`);
    }
  }
  return delivered;
}

export function createInboxNoticesDelivery(options: DeliverNoticesOptions = {}): InboxNoticesDelivery {
  let queue: Promise<void> = Promise.resolve();
  const deliver = ((p: InboxNoticesPayload): Promise<void> => {
    queue = queue.then(() =>
      deliverInboxNotices({ ...p, ...options }).then(
        () => undefined,
        (err) => options.log?.warn(`[updates] could not deliver notices: ${String(err)}`),
      ),
    );
    return queue;
  }) as InboxNoticesDelivery;
  deliver.flush = () => queue;
  return deliver;
}
