import { isOperatorQuestion } from "../channels/operator/question.js";
import type { OperatorRequest, Urgency } from "../channels/operator/registry.js";
import { operatorRequestSourceChat } from "../channels/operator/request-entries.js";
import type { SessionTeamRow } from "../chat-catalog/session-team.js";
import { normalizeNotificationLevel } from "../notifications/index.js";
import { divisionDisplayName, placeRows } from "./divisions.js";
import { divisionRowOf } from "./tree.js";

/**
 * What needs the operator in an arc, as `arc.needs` answers it. A question for
 * the operator is a request in the operator inbox (`operator.ask`, the bell)
 * that still waits for an answer (`channels/operator/question.ts` says what
 * that is) and was asked from a chat in the arc. A journal entry is never one: a `waiting`
 * entry is an agent's work status, listed by `arc.waiting`, and records no
 * addressee. Every view of "Needs you" (the organisation pop-up, the live arc
 * app) draws this answer and decides nothing of its own.
 *
 * A question belongs to an arc when the chat that asked is in the arc's tree.
 * One asked by a flow, a job, a schedule, a webhook or a harness has no chat
 * there, and stays in the bell. Pure: the reads are the caller's.
 */

/** One question, as a page shows it. The request's token is never in it. */
export type ArcNeedItem = {
  /** The request's id: answered with `operator.respondToRequest`. */
  id: string;
  /** The chat that asked, and the name it goes by. */
  sessionKey: string;
  label: string | null;
  divisionId: string | null;
  divisionName: string | null;
  question: string;
  /** What the asker added: its recommendation and what happens with no answer. */
  context: string | null;
  /** The choices it offers; empty when the answer is free text. */
  options: string[];
  /** The asker's recommended answer, when it gave one: one of `options`, or a choice of its own. */
  recommendation?: string;
  urgency: Urgency;
  /** One-line reason why an Urgent question needs the person now (D7, N-08). */
  reason?: string;
  /** When it was asked (ms). */
  since: number;
  /** When it expires unanswered (ms), when it has a deadline. */
  deadline: number | null;
  /** When the operator last pressed "Explain more" on it (ms), until the asker updates it: the card says so. */
  explainRequestedAt?: number;
};

const toMs = (iso: string | undefined): number | null => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

/**
 * The questions of this arc, oldest first, at most `limit`. `truncated` when
 * the limit cut the list, or when `requestsCut` says the inbox read stopped
 * before the end.
 */
export function buildNeedItems(params: {
  rows: readonly SessionTeamRow[];
  requests: readonly OperatorRequest[];
  limit: number;
  /** The caller's read of the inbox stopped at its own ceiling. */
  requestsCut?: boolean;
  divisionNames?: ReadonlyMap<string, string>;
}): { items: ArcNeedItem[]; truncated: boolean } {
  // Keys are compared as `sameChat` compares them, ignoring case; the item names the chat as the tree does.
  const byKey = new Map(params.rows.map((row) => [row.key.toLowerCase(), row]));
  const placed = placeRows(params.rows.map(divisionRowOf));
  const items: ArcNeedItem[] = [];
  for (const request of params.requests) {
    const asking = operatorRequestSourceChat(request.source);
    const row = asking ? byKey.get(asking.toLowerCase()) : undefined;
    if (!row || !isOperatorQuestion(request)) {
      continue;
    }
    const divisionId = placed.get(row.key) ?? null;
    const explainRequestedAt = toMs(request.explainRequestedAt);
    items.push({
      id: request.id,
      sessionKey: row.key,
      label: row.label ?? row.displayName ?? null,
      divisionId,
      divisionName: divisionId ? divisionDisplayName(divisionId, params.divisionNames) : null,
      question: request.question,
      context: request.context?.trim() ? request.context : null,
      options: Array.isArray(request.options) ? [...request.options] : [],
      ...(request.recommendation ? { recommendation: request.recommendation } : {}),
      urgency: normalizeNotificationLevel(request.urgency),
      ...(request.reason ? { reason: request.reason } : {}),
      since: toMs(request.createdAt) ?? 0,
      deadline: toMs(request.deadline),
      ...(explainRequestedAt !== null ? { explainRequestedAt } : {}),
    });
  }
  items.sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
  return {
    items: items.slice(0, params.limit),
    truncated: items.length > params.limit || params.requestsCut === true,
  };
}
