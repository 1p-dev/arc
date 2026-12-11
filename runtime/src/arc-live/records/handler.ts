/**
 * `arc.records.list`: an arc's filed tasks or decisions, for the org view's
 * Tasks and Decisions tabs (`list.ts` says what is read and how). READ scope,
 * like `arc.tree`. Who it answers is `caller.ts`: the operator's own
 * connection and an Arc app of the chat's project, and nobody else, checked
 * here before anything is read.
 */

import { ErrorCodes, errorShape } from "../../gateway/protocol/index.js";
import { invalidRequest, readRequestParams, readSessionKeyParam } from "../../gateway/server-methods/request-params.js";
import type { GatewayRequestHandlers } from "../../gateway/server-methods/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { ArcLiveDeps } from "../deps.js";
import { divisionRowOf } from "../tree.js";
import { chatAccess, RECORDS_APP_OTHER_PROJECT, RECORDS_CALLER_REFUSED, recordsCallerOf } from "./caller.js";
import { listRecords } from "./list.js";
import { type DivisionRank, divisionRanksFor } from "./own-divisions.js";
import { RECORD_SEARCH_MAX_CHARS } from "./search.js";
import { TASK_SECTIONS, type TaskSection } from "./task-sections.js";

export const ARC_RECORDS_LIST_METHOD = "arc.records.list";
/** Items answered when the caller names no limit, and the most ever answered. */
export const ARC_RECORDS_DEFAULT_LIMIT = 200;
export const ARC_RECORDS_MAX_LIMIT = 1_000;
/** The furthest a page may start: more than the walk's 20,000-file cap could ever match. */
export const ARC_RECORDS_MAX_OFFSET = 100_000;
/** Rows of the team tree read for the asking arc's divisions, as `arc.tree` reads at most. */
const TREE_ROWS = 1_000;

const PARAMS: ReadonlySet<string> = new Set([
  "sessionKey",
  "kind",
  "division",
  "status",
  "limit",
  "offset",
  "repo",
  "order",
  "open",
  "section",
  "ids",
  "text",
]);
/** The most record ids one read names (a page's tasks the journal names, and the ids each could be). */
export const ARC_RECORDS_MAX_IDS = 500;
const RECORD_ID_PARAM = /^[TD]-[0-9A-Za-z][0-9A-Za-z_-]{0,250}$/;
/** One records repo, `owner/name`, as an arc's map names it (`arc-repos.ts`). */
const REPO_PARAM = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const KINDS = new Set(["task", "decision"]);

type Handler = GatewayRequestHandlers[string];

const log = createSubsystemLogger("arc-records");

function optionalText(value: unknown, name: string): { ok: true; value?: string } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true };
  }
  return typeof value === "string" && value.trim() && value.length <= 200
    ? { ok: true, value: value.trim() }
    : { ok: false, message: `${ARC_RECORDS_LIST_METHOD} ${name} must be a non-empty string.` };
}

/** A system error's code (`ENOENT`), or `none`; never its message. */
function errorCodeOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "none";
}

/**
 * The asking arc's own divisions first and its stored division display names,
 * or empty when the team tree cannot be read: never a failed call (5d06abdb's
 * look at #327). Its error's class only is logged.
 */
function treeContextOrNone(
  live: ArcLiveDeps,
  sessionKey: string,
  needRanks: boolean,
  needDivisionNames: boolean,
): { rankOf?: DivisionRank; divisionNames?: ReadonlyMap<string, string> } {
  if (!needRanks && !needDivisionNames) {
    return {};
  }
  try {
    const tree = live.readTree(sessionKey, needRanks ? TREE_ROWS : 1);
    const rankOf = needRanks ? divisionRanksFor(sessionKey, tree.rows.map(divisionRowOf)) : undefined;
    const divisionNames = needDivisionNames && tree.rootKey ? live.readDivisionNames?.(tree.rootKey) : undefined;
    return {
      ...(rankOf ? { rankOf } : {}),
      ...(divisionNames && divisionNames.size > 0 ? { divisionNames } : {}),
    };
  } catch (error) {
    log.warn("arc.records.list could not read the team tree: newest first, every division alike", {
      evt: "arc-records-tree-unread",
      errorClass: error instanceof Error ? error.constructor.name.slice(0, 60) : typeof error,
    });
    return {};
  }
}

export function createArcRecordsHandler(deps: () => ArcLiveDeps): Handler {
  return async ({ params: raw, respond, client }) => {
    const caller = recordsCallerOf(client);
    if (!caller) {
      return respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, RECORDS_CALLER_REFUSED));
    }
    const params = readRequestParams(raw, PARAMS, ARC_RECORDS_LIST_METHOD);
    if (!params.ok) {
      return invalidRequest(respond, params.message);
    }
    const {
      sessionKey: rawKey,
      kind,
      division,
      status,
      limit,
      offset,
      repo,
      order,
      open,
      section,
      ids,
      text,
    } = params.value;
    const sessionKey = readSessionKeyParam(rawKey, `${ARC_RECORDS_LIST_METHOD} needs sessionKey: a chat in the arc.`);
    if (!sessionKey.ok) {
      return invalidRequest(respond, sessionKey.message);
    }
    if (typeof kind !== "string" || !KINDS.has(kind)) {
      return invalidRequest(respond, `${ARC_RECORDS_LIST_METHOD} needs kind: task or decision.`);
    }
    const divisionParam = optionalText(division, "division");
    const statusParam = optionalText(status, "status");
    if (!divisionParam.ok) {
      return invalidRequest(respond, divisionParam.message);
    }
    if (!statusParam.ok) {
      return invalidRequest(respond, statusParam.message);
    }
    if (
      limit !== undefined &&
      !(typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= ARC_RECORDS_MAX_LIMIT)
    ) {
      return invalidRequest(
        respond,
        `${ARC_RECORDS_LIST_METHOD} limit must be a whole number from 1 to ${ARC_RECORDS_MAX_LIMIT}.`,
      );
    }
    // One repo's records only, so a page can read a repo past the newest `limit` of all of them (A-1125-60).
    if (repo !== undefined && !(typeof repo === "string" && REPO_PARAM.test(repo) && !/\/\.+$/.test(repo))) {
      return invalidRequest(respond, `${ARC_RECORDS_LIST_METHOD} repo must be one records repo, owner/name.`);
    }
    if (
      offset !== undefined &&
      !(typeof offset === "number" && Number.isInteger(offset) && offset >= 0 && offset <= ARC_RECORDS_MAX_OFFSET)
    ) {
      return invalidRequest(
        respond,
        `${ARC_RECORDS_LIST_METHOD} offset must be a whole number from 0 to ${ARC_RECORDS_MAX_OFFSET}.`,
      );
    }
    // Plain newest first, for a page that reads a list a page at a time (A-1126-12).
    if (order !== undefined && order !== "newest") {
      return invalidRequest(respond, `${ARC_RECORDS_LIST_METHOD} order must be newest, or left out.`);
    }
    // Open or settled decisions; a task has its own statuses and no such split.
    if (open !== undefined && (typeof open !== "boolean" || kind !== "decision")) {
      return invalidRequest(
        respond,
        `${ARC_RECORDS_LIST_METHOD} open must be true or false, and only with kind decision.`,
      );
    }
    // Tasks only: those in these sections by their filed status (A-1126-23).
    if (
      section !== undefined &&
      (kind !== "task" ||
        !Array.isArray(section) ||
        section.length === 0 ||
        !section.every((one) => typeof one === "string" && (TASK_SECTIONS as readonly string[]).includes(one)))
    ) {
      return invalidRequest(
        respond,
        `${ARC_RECORDS_LIST_METHOD} section must be a list of ${TASK_SECTIONS.join(", ")}, and only with kind task.`,
      );
    }
    // The records a page names by id: whole ids, a bounded list.
    if (
      ids !== undefined &&
      (!Array.isArray(ids) ||
        ids.length > ARC_RECORDS_MAX_IDS ||
        !ids.every((one) => typeof one === "string" && RECORD_ID_PARAM.test(one)))
    ) {
      return invalidRequest(
        respond,
        `${ARC_RECORDS_LIST_METHOD} ids must be a list of at most ${ARC_RECORDS_MAX_IDS} record ids.`,
      );
    }
    if (text !== undefined && !(typeof text === "string" && text.length <= RECORD_SEARCH_MAX_CHARS)) {
      return invalidRequest(
        respond,
        `${ARC_RECORDS_LIST_METHOD} text must be words of at most ${RECORD_SEARCH_MAX_CHARS} characters.`,
      );
    }
    try {
      const live = deps();
      // One point read whether the chat is known or not: a range read for a known chat and a point read for an
      // unknown one would tell a caller which chats exist by how long the answer takes.
      const known = live.chatKnown(sessionKey.value);
      const sources = await live.records();
      const projectId = sources.projectOf(sessionKey.value);
      const access = chatAccess(caller, { known, projectId });
      if (access === "refused") {
        return respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, RECORDS_APP_OTHER_PROJECT));
      }
      if (access === "unknown") {
        return respond(true, { ok: false, code: "unknown_session", message: "No chat with that key is known here." });
      }
      // The asking arc's own division and those below it first (A-1125-60), from the team tree as `arc.tree` reads it.
      // Not needed when one division is asked for, or plain newest first.
      const trimmedText = typeof text === "string" && text.trim() ? text.trim().toLowerCase() : undefined;
      const { rankOf, divisionNames } = treeContextOrNone(
        live,
        sessionKey.value,
        divisionParam.value === undefined && order === undefined,
        trimmedText !== undefined,
      );
      const answer = await listRecords(
        {
          projectId,
          kind: kind as "task" | "decision",
          division: divisionParam.value,
          status: statusParam.value,
          limit: limit ?? ARC_RECORDS_DEFAULT_LIMIT,
          offset: offset ?? 0,
          ...(typeof repo === "string" ? { repo } : {}),
          ...(rankOf ? { rankOf } : {}),
          ...(order === "newest" ? { newest: true } : {}),
          ...(typeof open === "boolean" ? { open } : {}),
          ...(Array.isArray(section) ? { sections: section as TaskSection[] } : {}),
          ...(Array.isArray(ids) ? { ids: ids as string[] } : {}),
          ...(trimmedText ? { text: trimmedText } : {}),
          ...(divisionNames ? { divisionNames } : {}),
        },
        sources,
      );
      respond(true, answer);
    } catch (error) {
      // The error's message can name a path on the host or quote a file: the log keeps its class and code only.
      log.warn("arc.records.list could not read the record repository", {
        evt: "arc-records-read-failed",
        errorClass: error instanceof Error ? error.constructor.name.slice(0, 60) : typeof error,
        code: errorCodeOf(error),
      });
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "The record repository could not be read."));
    }
  };
}
