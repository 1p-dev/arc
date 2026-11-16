import { readStringArrayParam } from "./common.js";
import { readSessionsListScope, type SessionsListScope } from "./sessions-list-scope.js";

/** The kinds `sessions_list` can filter on, as `classifySessionKind` names them. */
const LISTABLE_KINDS = new Set(["main", "group", "cron", "hook", "node", "other"]);

/** The most messages one row attaches. */
const SESSIONS_LIST_MAX_MESSAGES = 20;

/** Coerce an epoch-ms number or an ISO date string to epoch ms; undefined if unusable. */
function toEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
}

function wholeNumber(value: unknown, min: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export type SessionsListParams = {
  scope: SessionsListScope;
  allowedKinds?: Set<string>;
  limit: number;
  cursor?: string;
  skip?: number;
  activeMinutes?: number;
  messageLimit: number;
  /** Every field of each row: asked for, or implied by attaching messages. */
  full: boolean;
  filterAgentId?: string;
  search?: string;
  regex?: true;
  updatedAfter?: number;
  updatedBefore?: number;
  includeDerivedTitles?: true;
};

/** `sessions_list`'s arguments, read once at the boundary. */
export function readSessionsListParams(
  params: Record<string, unknown>,
  bounds: { defaultLimit: number; maxLimit: number },
): SessionsListParams {
  const kinds = (readStringArrayParam(params, "kinds") ?? [])
    .map((value) => value.trim().toLowerCase())
    .filter((value) => LISTABLE_KINDS.has(value));
  const messageLimit = Math.min(wholeNumber(params.messageLimit, 0) ?? 0, SESSIONS_LIST_MAX_MESSAGES);
  return {
    scope: readSessionsListScope(params.scope),
    allowedKinds: kinds.length ? new Set(kinds) : undefined,
    limit: Math.min(bounds.maxLimit, wholeNumber(params.limit, 1) ?? bounds.defaultLimit),
    cursor: nonEmpty(params.cursor),
    skip: wholeNumber(params.skip, 0),
    activeMinutes: wholeNumber(params.activeMinutes, 1),
    messageLimit,
    full: params.full === true || messageLimit > 0,
    filterAgentId: nonEmpty(params.agentId),
    search: nonEmpty(params.search),
    regex: params.regex === true ? true : undefined,
    updatedAfter: toEpochMs(params.updatedAfter),
    updatedBefore: toEpochMs(params.updatedBefore),
    includeDerivedTitles: params.includeDerivedTitles === true ? true : undefined,
  };
}
