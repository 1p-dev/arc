/**
 * The `trash-purge` permission request: permanently delete chats in the Trash, put to the operator on a card in the
 * chat that asked. Raised only by the `trash` tool (action=purge), for a selection of chats, one project's Trash or
 * all of it. Nothing is deleted until the operator says yes, and the yes is for what the card names: its scope and
 * the exact number of chats it deletes, linked child chats included.
 *
 * The card carries a digest of the exact keys it would delete. The gateway reads the scope again before the card is
 * raised (so the project's name and the count shown are the runtime's own, never the asking agent's words) and again
 * at Allow: when the set is not the same, nothing is deleted and the card says to ask again
 * (`agents/tools/sessions/trash-purge.ts`).
 */

export const TRASH_PURGE_SCOPES = ["selection", "project", "all"] as const;
export type TrashPurgeScopeName = (typeof TRASH_PURGE_SCOPES)[number];

/** The most chats one call names, for a restore or a chosen purge: the session recovery batch's cap. */
export const TRASH_KEYS_MAX = 100;

export type TrashPurgeRequestChange = {
  kind: "trash-purge";
  scope: TrashPurgeScopeName;
  /** selection: the chats chosen, by exact key; each takes its linked child chats in the Trash with it. */
  keys?: string[];
  /** project: the project whose Trash it empties, and its name as the runtime read it. */
  projectId?: string;
  projectName?: string;
  /** project, all: the runs the Trash page leaves out (cron, subagent and flowdown runs) are included. */
  includeHidden?: boolean;
  /** The exact number of chats it deletes. */
  count: number;
  /** sha256 of the sorted keys it deletes: the same set at Allow, or nothing is deleted. */
  digest: string;
};

const DIGEST = /^[0-9a-f]{64}$/u;
const KEY = /^[^\s]{1,512}$/u;
const ID = /^[^\s]{1,200}$/u;

function line(raw: unknown, max: number): string | undefined {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text && text.length <= max && !/[\r\n]/u.test(text) ? text : undefined;
}

/** A `trash-purge` change as the tool raises it, or the reason it is refused. */
export function normalizeTrashPurgeRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: TrashPurgeRequestChange } | { ok: false; reason: string } {
  const scope = TRASH_PURGE_SCOPES.find((name) => name === raw.scope);
  if (!scope) {
    return { ok: false, reason: `scope is one of ${TRASH_PURGE_SCOPES.join(", ")}` };
  }
  const count = raw.count;
  if (!(typeof count === "number" && Number.isInteger(count) && count > 0 && count <= 1_000_000)) {
    return { ok: false, reason: "count is the number of chats it deletes, at least one" };
  }
  if (typeof raw.digest !== "string" || !DIGEST.test(raw.digest)) {
    return { ok: false, reason: "digest is the digest the trash tool reads for the scope" };
  }
  const base = { kind: "trash-purge" as const, scope, count, digest: raw.digest };
  if (scope === "selection") {
    const keys = Array.isArray(raw.keys) ? raw.keys : [];
    if (
      keys.length === 0 ||
      keys.length > TRASH_KEYS_MAX ||
      !keys.every((key) => typeof key === "string" && KEY.test(key)) ||
      new Set(keys).size !== keys.length
    ) {
      return { ok: false, reason: `keys are the chosen chats' exact keys, 1 to ${TRASH_KEYS_MAX}, each once` };
    }
    return { ok: true, change: { ...base, keys: keys as string[] } };
  }
  const includeHidden = raw.includeHidden === true ? { includeHidden: true } : {};
  if (scope === "all") {
    return { ok: true, change: { ...base, ...includeHidden } };
  }
  const projectId = typeof raw.projectId === "string" ? raw.projectId.trim() : "";
  const projectName = line(raw.projectName, 200);
  if (!ID.test(projectId) || !projectName) {
    return { ok: false, reason: "projectId is a project's id and projectName its name, one short line" };
  }
  return { ok: true, change: { ...base, projectId, projectName, ...includeHidden } };
}

function chats(count: number): string {
  return count === 1 ? "1 chat" : `${count} chats`;
}

/** Where the chats are, as the end of "permanently delete N chats <this>". */
function scopeWords(change: TrashPurgeRequestChange): string {
  const hidden = change.includeHidden ? ", the runs the Trash page leaves out included" : "";
  switch (change.scope) {
    case "selection": {
      const chosen = change.keys?.length ?? 0;
      return change.count > chosen
        ? `in the Trash: the ${chosen} chosen and the linked child chats under them`
        : "chosen in the Trash";
    }
    case "project":
      return `in the Trash of the project ${change.projectName}${hidden}`;
    case "all":
      return `in the Trash, every project's${hidden}`;
  }
}

/** What the change does, as the end of "Nova asks to <this>". */
export function describeTrashPurgeChangeAsked(change: TrashPurgeRequestChange): string {
  return `permanently delete ${chats(change.count)} ${scopeWords(change)}, which cannot be undone`;
}

/** What an approved purge answered (`trash-purge.ts`), read by field. */
function purgeResult(outcomeData: Record<string, unknown> | undefined): {
  deleted: number;
  failed: Array<{ key: string; chats: number; error: string }>;
  left: string[];
} {
  const failed = Array.isArray(outcomeData?.failed)
    ? (outcomeData.failed as unknown[]).flatMap((row) => {
        const entry = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
        return typeof entry.key === "string"
          ? [
              {
                key: entry.key,
                chats: typeof entry.chats === "number" && entry.chats > 0 ? entry.chats : 1,
                error: typeof entry.error === "string" ? entry.error : "failed",
              },
            ]
          : [];
      })
    : [];
  const left = Array.isArray(outcomeData?.left)
    ? (outcomeData.left as unknown[]).filter((key): key is string => typeof key === "string")
    : [];
  const deleted = typeof outcomeData?.deleted === "number" ? outcomeData.deleted : 0;
  return { deleted, failed, left };
}

/** What the asking agent is told once the card is settled. */
export function describeTrashPurgeRequestOutcome(
  change: TrashPurgeRequestChange,
  status: "approved" | "denied" | "expired",
  outcomeData?: Record<string, unknown>,
): string {
  const what = `${chats(change.count)} ${scopeWords(change)}`;
  switch (status) {
    case "approved": {
      const { deleted, failed, left } = purgeResult(outcomeData);
      const kept = failed.reduce((sum, row) => sum + row.chats, 0);
      const failures =
        failed.length > 0
          ? ` ${chats(kept)} could not be deleted and ${kept === 1 ? "is" : "are"} still listed in the Trash, though some of ${kept === 1 ? "its" : "their"} files may already be gone: ${failed
              .slice(0, 10)
              .map((row) => `${row.key} (${row.error})`)
              .join("; ")}${failed.length > 10 ? ` and ${failed.length - 10} more` : ""}.`
          : "";
      const gone =
        left.length > 0
          ? ` ${chats(left.length)} had left the Trash meanwhile and ${left.length === 1 ? "was" : "were"} not touched.`
          : "";
      return `The operator approved your request: of the ${what}, ${deleted} ${deleted === 1 ? "was" : "were"} permanently deleted.${failures}${gone} Tell the operator plainly, and continue the task.`;
    }
    case "denied":
      return `The operator said no to permanently deleting ${what}. Nothing was deleted, and they are still in the Trash. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to permanently delete ${what} in time, so nothing was deleted. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}
