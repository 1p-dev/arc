/**
 * The `trash` tool: what the Trash page (/trash) does, for an agent (AGENTS.md: every UI function has an agent
 * equivalent). It lists the Trash, one project's or every project's, a page at a time; restores chats by their exact
 * keys; and empties it, a selection, one project's or all of it, which only the operator's yes on a card does.
 *
 * It reads the Trash as the page's own methods read it (`trash.list` is `trashChatList`), and writes only through the
 * agents' existing restore and permanent delete (`trash-ops.ts`), so there is no second path for either. The runs the
 * page leaves out (cron, subagent and flowdown runs) are listed and counted only when asked for.
 *
 * Main and owner only, like the session recovery tools beside it: the Trash is the whole instance's, every agent's
 * deleted chats in every project, so reading it, restoring from it and asking to empty it is the operator's own
 * business, from a turn the operator is driving. The ui-trash skill says when and how. Deferred: loaded on demand.
 */

import { TRASH_KEYS_MAX, TRASH_PURGE_SCOPES } from "../../../canon/permission-requests-trash.js";
import { withLoopbackGateway } from "../../../gateway/loopback/client.js";
import { resolveProjectIdByIdOrName } from "../../../projects/store.js";
import { trashChatCount, trashChatList, trashChatProjectCounts } from "../../../trash/chat-trash.js";
import {
  readTrashPurgeSet,
  trashListFilters,
  trashProjectName,
  type TrashPurgeScope,
} from "../../../trash/purge-scope.js";
import { agentHasLocalResourcePrincipal } from "../../policy/local-resource-principal.js";
import { askForAccess } from "../permission-request-tool.js";
import {
  describeOperatorDeviceDenial,
  resolveOperatorDeviceDenial,
  type OperatorDeviceTurn,
} from "../policy/operator-devices.js";
import { runRestoreFromTrashOp } from "./trash-ops.js";

export const TRASH_TOOL_NAME = "trash";

const ACTIONS = ["list", "restore", "purge"] as const;
type Action = (typeof ACTIONS)[number];

const LIST_DEFAULT = 50;
const LIST_MAX = 200;

export type TrashToolContext = {
  agentId?: unknown;
  sessionKey?: unknown;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function chats(count: number): string {
  return count === 1 ? "1 chat" : `${count} chats`;
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
}

/** The exact keys a call names, or the reason they cannot be used. */
function readKeys(value: unknown): { ok: true; keys: string[] } | { ok: false; message: string } {
  const keys = Array.isArray(value)
    ? [...new Set(value.filter((key): key is string => typeof key === "string").map((key) => key.trim()))].filter(
        Boolean,
      )
    : [];
  if (keys.length === 0 || keys.length > TRASH_KEYS_MAX) {
    return {
      ok: false,
      message: `keys are the chats' exact keys from action=list, 1 to ${TRASH_KEYS_MAX}. Never guess one from a title.`,
    };
  }
  return { ok: true, keys };
}

/** A project by id or exact name; the id as given when the project is gone and only its Trash is left. */
function readProjectId(value: unknown): string | undefined {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) {
    return undefined;
  }
  try {
    return resolveProjectIdByIdOrName(raw);
  } catch {
    return raw;
  }
}

function list(params: Record<string, unknown>) {
  const projectId = readProjectId(params.projectId);
  const includeHidden = params.includeHidden === true;
  const limit = integer(params.limit, LIST_DEFAULT, 1, LIST_MAX);
  const offset = integer(params.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const filters = trashListFilters({ projectId, includeHidden });
  const rows = trashChatList({ ...filters, limit, skip: offset });
  const total = trashChatCount(filters);
  const hidden = includeHidden ? 0 : trashChatCount(trashListFilters({ projectId, includeHidden: true })) - total;
  const names = new Map<string, string>();
  const named = (id: string) => {
    if (!names.has(id)) {
      names.set(id, trashProjectName(id));
    }
    return names.get(id)!;
  };
  const next = offset + rows.length < total ? offset + rows.length : undefined;
  return ok({
    scope: projectId ? { projectId, project: named(projectId) } : "every project",
    total,
    offset,
    ...(next !== undefined ? { next } : {}),
    chats: rows.map((row) => ({
      key: row.key,
      title: row.title ?? undefined,
      project: named(row.projectId),
      projectId: row.projectId,
      agentId: row.agentId,
      deletedAt: row.deletedAt,
      ...(row.parentKey ? { parentKey: row.parentKey } : {}),
    })),
    projects: trashChatProjectCounts(trashListFilters({ includeHidden })).map((row) => ({
      projectId: row.projectId,
      project: named(row.projectId),
      count: row.count,
    })),
    ...(includeHidden ? { includeHidden: true } : {}),
    note:
      `${chats(total)} in the Trash${projectId ? ` of ${named(projectId)}` : ""}, newest first` +
      (next !== undefined ? `; pass offset=${next} for the next page` : "") +
      ". A chat with parentKey is a linked child chat, restored and deleted with its parent." +
      (hidden > 0
        ? ` ${hidden} more ${hidden === 1 ? "is a run" : "are runs"} the Trash page leaves out (cron, subagent and flowdown runs); pass includeHidden: true to see ${hidden === 1 ? "it" : "them"}.`
        : ""),
  });
}

async function restore(params: Record<string, unknown>) {
  const read = readKeys(params.keys);
  if (!read.ok) {
    return err("invalid_params", `restore needs ${read.message}`);
  }
  const results = await withLoopbackGateway(async (c) => {
    const out: Array<Record<string, unknown>> = [];
    const restoredWith = new Map<string, string>();
    for (const key of read.keys) {
      const root = restoredWith.get(key);
      if (root) {
        out.push({ key, restored: true, with: root });
        continue;
      }
      try {
        const done = await runRestoreFromTrashOp(c, key);
        if (done.restoredSessionKeys.length === 0) {
          out.push({ key, restored: false, error: "not_found", message: "Not in the Trash; nothing was restored." });
          continue;
        }
        for (const restored of done.restoredSessionKeys) {
          restoredWith.set(restored, done.canonicalKey);
        }
        out.push({ key, restored: true, chats: done.restoredSessionKeys.length });
      } catch (error) {
        out.push({ key, restored: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return out;
  });
  const restored = results.filter((row) => row.restored === true).length;
  const body = {
    restored,
    failed: results.length - restored,
    results,
    note: `${restored} of ${results.length} restored, each with its linked child chats; a restored chat is back in its project's sidebar.`,
  };
  if (restored > 0) {
    return ok(body);
  }
  const notFound = results.every((row) => row.error === "not_found");
  return notFound
    ? { ...err("not_found", "None of these chats is in the Trash, so nothing was restored."), ...body }
    : { ...err("trash_failed", "Nothing was restored; each result says why."), ...body };
}

function purgeScope(
  params: Record<string, unknown>,
): { ok: true; scope: TrashPurgeScope; projectName?: string } | { ok: false; message: string } {
  const name = TRASH_PURGE_SCOPES.find((one) => one === params.scope);
  if (!name) {
    return {
      ok: false,
      message: `purge needs scope: selection (with keys), project (with projectId) or all. It never defaults to everything.`,
    };
  }
  const includeHidden = params.includeHidden === true;
  if (name === "selection") {
    const read = readKeys(params.keys);
    return read.ok
      ? { ok: true, scope: { scope: "selection", keys: read.keys } }
      : { ok: false, message: read.message };
  }
  if (name === "project") {
    const projectId = readProjectId(params.projectId);
    return projectId
      ? { ok: true, scope: { scope: "project", projectId, includeHidden }, projectName: trashProjectName(projectId) }
      : { ok: false, message: "scope=project needs projectId: a project's id or exact name." };
  }
  return { ok: true, scope: { scope: "all", includeHidden } };
}

async function purge(ctx: TrashToolContext, agentId: string, params: Record<string, unknown>) {
  const read = purgeScope(params);
  if (!read.ok) {
    return err("invalid_params", read.message);
  }
  const set = readTrashPurgeSet(read.scope);
  if (set.missing.length > 0) {
    return err(
      "not_found",
      `Not in the Trash: ${set.missing.join(", ")}. Nothing was asked. Take the keys from action=list.`,
    );
  }
  if (set.count === 0) {
    return err("not_found", "The Trash holds nothing there, so there is nothing to delete. Nothing was asked.");
  }
  const scope = read.scope;
  const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
  // No reason line: the card is the runtime's own words, the scope and the count, with nothing an agent wrote
  // beside them to make a large delete read as a small one.
  const asking = await askForAccess({
    requesterId: agentId,
    change: {
      kind: "trash-purge",
      scope: scope.scope,
      ...(scope.scope === "selection" ? { keys: [...scope.keys] } : {}),
      ...(scope.scope === "project" ? { projectId: scope.projectId, projectName: read.projectName } : {}),
      ...(scope.scope !== "selection" && scope.includeHidden ? { includeHidden: true } : {}),
      count: set.count,
      digest: set.digest,
    },
    reason: "",
    sessionKey,
    operatorDeviceTurn: ctx.operatorDeviceTurn ?? { sessionKey, agentId },
  });
  if (!asking.ok) {
    return err(asking.denial ? "operator_only" : "ask_refused", asking.message);
  }
  return ok({
    asked: true,
    pending: true,
    requestId: asking.requestId,
    question: asking.question,
    count: set.count,
    ...(asking.alreadyAsked ? { alreadyAsked: true } : {}),
    note:
      `${asking.message} The card names the scope and the ${chats(set.count)} it deletes, linked child chats included. ` +
      "Nothing is deleted until the operator says yes, and if the Trash changes before then, nothing is deleted and you ask again.",
  });
}

export function createTrashTool(ctx: TrashToolContext = {}) {
  const agentId = typeof ctx.agentId === "string" ? ctx.agentId.trim() : "";
  return {
    name: TRASH_TOOL_NAME,
    label: "Trash",
    ownerOnly: true,
    description:
      "The Trash (/trash): deleted chats, every agent's, in every project, until they are restored or permanently deleted. " +
      "action=list (projectId: an id or exact name, left out: every project; limit up to 200, offset; includeHidden): newest first, with each project's count; a chat with parentKey is a linked child chat. The cron, subagent and flowdown runs the page leaves out are listed only with includeHidden: true. " +
      `action=restore (keys: up to ${TRASH_KEYS_MAX} exact keys from list): each comes back with its linked child chats, as the page restores them. ` +
      "action=purge (scope: selection with keys, project with projectId, or all; includeHidden): permanently deletes, linked child chats included, and only on the operator's yes on a card in this chat that names the scope and the exact count; nothing is deleted before, and nothing if the Trash changes before they answer. Tell the operator what it deletes in your reply too. " +
      "Use exact keys from list, never a guess from a title. Main and owner only.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS], description: "What to do. Defaults to list." },
        projectId: {
          type: "string",
          description: "list, purge scope=project: a project's id or exact name. Left out on list: every project.",
        },
        includeHidden: {
          type: "boolean",
          description: "list, purge: include the cron, subagent and flowdown runs the Trash page leaves out.",
        },
        limit: { type: "integer", minimum: 1, maximum: LIST_MAX, description: "list: rows per page (default 50)." },
        offset: { type: "integer", minimum: 0, description: "list: where the page starts, from the last page's next." },
        keys: {
          type: "array",
          items: { type: "string" },
          maxItems: TRASH_KEYS_MAX,
          description: "restore, purge scope=selection: the chats' exact keys from list.",
        },
        scope: {
          type: "string",
          enum: [...TRASH_PURGE_SCOPES],
          description: "purge: selection (keys), project (projectId) or all. Required: it never defaults to all.",
        },
      },
      required: [],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      if (!agentId) {
        return err("caller_identity_required", "A caller agent identity is required.");
      }
      if (!agentHasLocalResourcePrincipal(agentId)) {
        return err("sandboxed_agent", "A sandboxed agent does not reach the Trash. Ask the operator's main agent.");
      }
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
      const turn = ctx.operatorDeviceTurn ?? { sessionKey, agentId };
      if (!turn.sessionKey?.trim() && !turn.runId?.trim() && !turn.origin) {
        return err(
          "operator_only",
          "The Trash is reached from a chat; this call names none. Nothing was read or changed.",
        );
      }
      const denial = resolveOperatorDeviceDenial(turn);
      if (denial) {
        return err(
          "operator_only",
          `The Trash is the operator's, and ${describeOperatorDeviceDenial(denial)}. Nothing was read or changed.`,
        );
      }
      const action = (typeof params.action === "string" ? params.action : "list") as Action;
      if (!ACTIONS.includes(action)) {
        return err("invalid_action", `action is one of ${ACTIONS.join(", ")}.`);
      }
      try {
        switch (action) {
          case "list":
            return list(params);
          case "restore":
            return await restore(params);
          case "purge":
            return await purge(ctx, agentId, params);
        }
      } catch (error) {
        return err("trash_failed", error instanceof Error ? error.message : String(error));
      }
    },
  };
}
