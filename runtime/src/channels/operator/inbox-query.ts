/**
 * Unified operator inbox classification, view resolver, preset registry,
 * cursor pagination, and indexed tag facet counts (Step 4 / N-12).
 *
 * One authoritative server rule answers every inbox surface:
 *   - Bell / Mobile BellSheet (`view: "bell"`)
 *   - Live Arc "Needs you" (`view: "needs-you"`, arc-tree scoped by `arc-live/needs.ts`)
 *   - Organisation pop-up (`view: "org-popup"`, shares `arc.needs`)
 *   - Admin > Alerts "History" (`view: "alerts-history"`)
 *
 * All tag filters and facet counts execute against the indexed
 * `operator_request_tags` table and `operator_requests` status/createdAt
 * indexes — never `LIKE`, never `json_each`, and never loading all rows into JS.
 */

import {
  extractNotificationKindFromTags,
  INSTALLATION_SCOPE_TAG,
  MAX_NOTIFICATION_TAG_FILTER_TERMS,
  type NotificationTagFilter,
} from "../../notifications/index.js";
import { getOrchestrationDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import { asksForAnswer } from "./question.js";
import {
  buildOperatorRequestRecipientFilterSql,
  buildOperatorRequestTagFilterSql,
  mapOperatorRequestRows,
  type OperatorRequest,
  type OperatorRequestCursor,
  type OperatorRequestRecipientFilter,
} from "./registry.js";

export const INBOX_ITEM_KINDS = ["question", "notice", "approval", "action"] as const;
export type InboxItemKind = (typeof INBOX_ITEM_KINDS)[number];

/**
 * Single authoritative classification of an `operator_requests` row.
 * Ephemeral `reply` alerts (N-10) are non-inbox pointers on `notification.web.alert`
 * and never enter `operator_requests`.
 */
export function classifyInboxItem(request: Pick<OperatorRequest, "expectReply" | "action" | "tags">): InboxItemKind {
  if (request.action) {
    return "action";
  }
  const taggedKind = extractNotificationKindFromTags(request.tags);
  if (taggedKind === "approval") {
    return "approval";
  }
  if (request.expectReply === false || taggedKind === "notice" || taggedKind === "info" || taggedKind === "test") {
    return "notice";
  }
  return asksForAnswer(request) ? "question" : "notice";
}

export const INBOX_VIEWS = ["bell", "needs-you", "org-popup", "alerts-history", "waiting", "history"] as const;
export type InboxView = (typeof INBOX_VIEWS)[number];

const INBOX_VIEW_SET: ReadonlySet<string> = new Set(INBOX_VIEWS);

export function isInboxView(raw: unknown): raw is InboxView {
  return typeof raw === "string" && INBOX_VIEW_SET.has(raw);
}

/**
 * Named list presets shown on inbox filter strips.
 * Step 5 (N-13) extends this table cleanly with `recipient:other` ("Waiting on others").
 */
export const INBOX_LIST_PRESET_IDS = ["all", "questions", "notices", "flows", "agents"] as const;
export type InboxListPresetId = (typeof INBOX_LIST_PRESET_IDS)[number];

export type InboxListPresetSpec = {
  readonly id: InboxListPresetId;
  readonly label: string;
  readonly tagFilter?: NotificationTagFilter;
  readonly facetTag?: string;
};

export const INBOX_LIST_PRESETS: readonly InboxListPresetSpec[] = [
  { id: "all", label: "All" },
  { id: "questions", label: "Questions", tagFilter: { all: ["kind:question"] }, facetTag: "kind:question" },
  { id: "notices", label: "Notices", tagFilter: { all: ["kind:notice"] }, facetTag: "kind:notice" },
  { id: "flows", label: "From flows", tagFilter: { all: ["source:flow"] }, facetTag: "source:flow" },
  { id: "agents", label: "From agents", tagFilter: { all: ["source:agent"] }, facetTag: "source:agent" },
];

const PRESET_BY_ID: ReadonlyMap<string, InboxListPresetSpec> = new Map(
  INBOX_LIST_PRESETS.map((preset) => [preset.id, preset]),
);

export function isInboxListPresetId(raw: unknown): raw is InboxListPresetId {
  return typeof raw === "string" && PRESET_BY_ID.has(raw);
}

export function resolveInboxPresetTagFilter(preset: InboxListPresetId | undefined): NotificationTagFilter | undefined {
  if (!preset) {
    return undefined;
  }
  return PRESET_BY_ID.get(preset)?.tagFilter;
}

export function mergeNotificationTagFilters(
  a: NotificationTagFilter | undefined,
  b: NotificationTagFilter | undefined,
): NotificationTagFilter | undefined {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  const dedupe = (first?: readonly string[], second?: readonly string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const entry of [...(first ?? []), ...(second ?? [])]) {
      if (!seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
    }
    return out;
  };
  const all = dedupe(a.all, b.all);
  const any = dedupe(a.any, b.any);
  const exclude = dedupe(a.exclude, b.exclude);
  const total = all.length + any.length + exclude.length;
  if (total > MAX_NOTIFICATION_TAG_FILTER_TERMS) {
    throw new RangeError(
      `Notification tag filter exceeds maximum of ${MAX_NOTIFICATION_TAG_FILTER_TERMS} terms (got ${total}).`,
    );
  }
  if (total === 0) {
    return undefined;
  }
  return {
    ...(all.length > 0 ? { all } : {}),
    ...(any.length > 0 ? { any } : {}),
    ...(exclude.length > 0 ? { exclude } : {}),
  };
}

export type InboxFacetCounts = {
  total: number;
  unread: number;
  presets: Record<InboxListPresetId, number>;
  tags: Record<string, number>;
};

export type ClassifiedOperatorRequest = OperatorRequest & {
  inboxKind: InboxItemKind;
};

export type QueryInboxViewParams = {
  view: InboxView;
  preset?: InboxListPresetId;
  /** Optional project scope: the project's own entries and the installation-wide ones (`projectTagFilter`). */
  projectId?: string;
  tags?: NotificationTagFilter;
  /** Recipient scope filter (N-13): defaults to `"mine"` so other contacts' items stay out of the operator's inbox. */
  recipient?: OperatorRequestRecipientFilter;
  limit?: number;
  /** Newest-first backward pagination cursor (`createdAt` or `updatedAt` + tie-break `id`). */
  before?: OperatorRequestCursor & { updatedAt?: string };
  includePretend?: boolean;
  includeCounts?: boolean;
  /** Optional additional tags to include in `counts.tags` (e.g. Step 5's `recipient:other`). */
  extraFacetTags?: readonly string[];
};

export type QueryInboxViewResult = {
  requests: ClassifiedOperatorRequest[];
  hasMore: boolean;
  nextCursor: (OperatorRequestCursor & { updatedAt?: string }) | null;
  counts?: InboxFacetCounts;
};

const SETTLED_STATUS_SQL = "('answered', 'dismissed', 'closed', 'timed_out', 'cancelled')";

function isUpdatedAtSortedView(view: InboxView): boolean {
  return view === "waiting" || view === "history";
}

/**
 * What one project's Inbox holds: the entries tagged with it, and those about the whole installation. A pretend
 * project's list (`includePretend`) holds its own entries only, so real ones never mix with test ones.
 *
 * It is an `any` filter, so it is always its own SQL clause: merged with a caller's `any` tags, the two would become
 * one OR and let other projects' entries in.
 */
function projectTagFilter(projectId: string | undefined, includePretend: boolean): NotificationTagFilter | undefined {
  const trimmed = typeof projectId === "string" ? projectId.trim() : "";
  if (!trimmed) {
    return undefined;
  }
  return { any: includePretend ? [`project:${trimmed}`] : [`project:${trimmed}`, INSTALLATION_SCOPE_TAG] };
}

function viewScopePredicate(
  view: Exclude<InboxView, "bell" | "waiting">,
  alias: string,
  includePretend: boolean,
  nowIso: string,
  hasLeadingPositiveTag = false,
): { sql: string; params: unknown[] } {
  const own = includePretend ? "" : ` AND ${alias}.pretend IS NULL`;
  const statusCol = hasLeadingPositiveTag ? `+${alias}.status` : `${alias}.status`;
  switch (view) {
    case "alerts-history":
      return {
        sql: `${statusCol} IN ${SETTLED_STATUS_SQL}${own}`,
        params: [],
      };
    case "history":
      return {
        sql: `${statusCol} IN ${SETTLED_STATUS_SQL} AND COALESCE(${alias}.noticeUnread, 0) = 0${own}`,
        params: [],
      };
    case "needs-you":
    case "org-popup":
      return {
        sql: `${statusCol} = 'pending' AND ${alias}.heldUntil IS NULL AND (${alias}.deadline IS NULL OR ${alias}.deadline > ?) AND COALESCE(${alias}.expectsReply, 1) = 1 AND ${alias}.action IS NULL${own}`,
        params: [nowIso],
      };
    default: {
      const exhaustive: never = view;
      throw new Error(`Unknown inbox view: ${String(exhaustive)}`);
    }
  }
}

function buildBeforeClause(
  before: (OperatorRequestCursor & { updatedAt?: string }) | undefined,
  alias: string,
  orderColumn: "createdAt" | "updatedAt",
): { sql: string; params: unknown[] } {
  if (!before) {
    return { sql: "", params: [] };
  }
  const cursorTs = orderColumn === "updatedAt" ? (before.updatedAt ?? before.createdAt) : before.createdAt;
  return {
    sql: ` AND (${alias}.${orderColumn} < ? OR (${alias}.${orderColumn} = ? AND ${alias}.id < ?))`,
    params: [cursorTs, cursorTs, before.id],
  };
}

/**
 * Build the exact SQL and params for `queryInboxView` (fetches `limit + 1` rows
 * so the caller can determine `hasMore` and `nextCursor` without a separate COUNT).
 */
export function buildInboxViewQuery(
  params: QueryInboxViewParams,
  nowIso: string = new Date().toISOString(),
): { sql: string; params: unknown[]; pageLimit: number } {
  const pageLimit = Math.max(1, Math.min(Math.floor(params.limit ?? 50), 500));
  const fetchLimit = pageLimit + 1;
  const includePretend = params.includePretend === true;
  const orderCol: "createdAt" | "updatedAt" = isUpdatedAtSortedView(params.view) ? "updatedAt" : "createdAt";
  const projectScope = projectTagFilter(params.projectId, includePretend);
  const projectFilter = buildOperatorRequestTagFilterSql(projectScope, "operator_requests");
  const mergedFilter = mergeNotificationTagFilters(resolveInboxPresetTagFilter(params.preset), params.tags);
  const callerFilter = buildOperatorRequestTagFilterSql(mergedFilter, "operator_requests", projectScope !== undefined);
  const tagFilter = {
    clause: `${projectFilter.clause}${callerFilter.clause}`,
    params: [...projectFilter.params, ...callerFilter.params],
  };
  const hasLeadingPositiveTag =
    projectScope !== undefined ||
    Boolean(mergedFilter?.all && mergedFilter.all.length > 0) ||
    Boolean(mergedFilter?.any && mergedFilter.any.length > 0);
  const recipientFilter = buildOperatorRequestRecipientFilterSql(params.recipient, {
    tableAlias: "operator_requests",
    hasLeadingTagIn: hasLeadingPositiveTag,
  });
  const before = buildBeforeClause(params.before, "operator_requests", orderCol);

  if (params.view === "bell" || params.view === "waiting") {
    const own = includePretend ? "" : " AND operator_requests.pretend IS NULL";
    if (hasLeadingPositiveTag) {
      // Tag filter drives via `SEARCH operator_request_tags` + PK lookup into `operator_requests`.
      // Unary `+` on status/noticeUnread prevents SQLite from choosing a status/recipient index
      // over the selective leading tag (e.g. `project:<id>`).
      return {
        sql: `SELECT * FROM operator_requests
          WHERE ((+operator_requests.status = 'pending' AND (operator_requests.deadline IS NULL OR operator_requests.deadline > ?))
                 OR +operator_requests.noticeUnread = 1)
            AND operator_requests.heldUntil IS NULL${own}${recipientFilter.clause}${before.sql}${tagFilter.clause}
          ORDER BY operator_requests.${orderCol} DESC, operator_requests.id DESC
          LIMIT ?`,
        params: [nowIso, ...recipientFilter.params, ...before.params, ...tagFilter.params, fetchLimit],
        pageLimit,
      };
    }
    // Without a leading positive tag, UNION keeps both branches indexed
    // (`idx_operator_requests_status_createdAt`/`_updatedAt` + partial `idx_operator_requests_unread_notices`).
    return {
      sql: `SELECT * FROM (
        SELECT * FROM operator_requests
        WHERE operator_requests.status = 'pending'
          AND operator_requests.heldUntil IS NULL
          AND (operator_requests.deadline IS NULL OR operator_requests.deadline > ?)${own}${recipientFilter.clause}${before.sql}${tagFilter.clause}
        UNION
        SELECT * FROM operator_requests
        WHERE operator_requests.noticeUnread = 1
          AND operator_requests.heldUntil IS NULL${own}${recipientFilter.clause}${before.sql}${tagFilter.clause}
      ) ORDER BY ${orderCol} DESC, id DESC LIMIT ?`,
      params: [
        nowIso,
        ...recipientFilter.params,
        ...before.params,
        ...tagFilter.params,
        ...recipientFilter.params,
        ...before.params,
        ...tagFilter.params,
        fetchLimit,
      ],
      pageLimit,
    };
  }

  const scope = viewScopePredicate(params.view, "operator_requests", includePretend, nowIso, hasLeadingPositiveTag);
  return {
    sql: `SELECT * FROM operator_requests
      WHERE ${scope.sql}${recipientFilter.clause}${before.sql}${tagFilter.clause}
      ORDER BY operator_requests.${orderCol} DESC, operator_requests.id DESC
      LIMIT ?`,
    params: [...scope.params, ...recipientFilter.params, ...before.params, ...tagFilter.params, fetchLimit],
    pageLimit,
  };
}

/**
 * Build the indexed SQL query for tag facet counts over one inbox view.
 * Exported so EXPLAIN QUERY PLAN tests verify zero full-table scans.
 */
export function buildInboxFacetCountQuery(params: {
  view: InboxView;
  facetTags: readonly string[];
  projectId?: string;
  recipient?: OperatorRequestRecipientFilter;
  includePretend?: boolean;
  nowIso?: string;
}): { sql: string; params: unknown[] } {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const includePretend = params.includePretend === true;
  const tags = [...new Set(params.facetTags.filter((tag) => typeof tag === "string" && tag.length > 0))];
  if (tags.length === 0) {
    return { sql: "SELECT '' AS tag, 0 AS cnt WHERE 0", params: [] };
  }
  const placeholders = tags.map(() => "?").join(", ");
  const projectFilter = buildOperatorRequestTagFilterSql(
    projectTagFilter(params.projectId, includePretend),
    "operator_requests",
  );
  const projectFilterR = buildOperatorRequestTagFilterSql(projectTagFilter(params.projectId, includePretend), "r");

  if (params.view === "bell" || params.view === "waiting") {
    const own = includePretend ? "" : " AND operator_requests.pretend IS NULL";
    const recipientFilter = buildOperatorRequestRecipientFilterSql(params.recipient, {
      tableAlias: "operator_requests",
      hasLeadingTagIn: Boolean(params.projectId?.trim()),
    });
    if (params.projectId?.trim()) {
      return {
        sql: `WITH view_ids AS (
          SELECT id FROM operator_requests
          WHERE ((+operator_requests.status = 'pending' AND (operator_requests.deadline IS NULL OR operator_requests.deadline > ?))
                 OR +operator_requests.noticeUnread = 1)
            AND operator_requests.heldUntil IS NULL${own}${recipientFilter.clause}${projectFilter.clause}
        )
        SELECT t.tag AS tag, COUNT(*) AS cnt
        FROM view_ids b
        JOIN operator_request_tags t ON t.requestId = b.id
        WHERE t.tag IN (${placeholders})
        GROUP BY t.tag`,
        params: [nowIso, ...recipientFilter.params, ...projectFilter.params, ...tags],
      };
    }
    return {
      sql: `WITH bell_ids AS (
        SELECT id FROM operator_requests
        WHERE status = 'pending' AND heldUntil IS NULL AND (deadline IS NULL OR deadline > ?)${own}${recipientFilter.clause}
        UNION
        SELECT id FROM operator_requests
        WHERE noticeUnread = 1 AND heldUntil IS NULL${own}${recipientFilter.clause}
      )
      SELECT t.tag AS tag, COUNT(*) AS cnt
      FROM bell_ids b
      JOIN operator_request_tags t ON t.requestId = b.id
      WHERE t.tag IN (${placeholders})
      GROUP BY t.tag`,
      params: [nowIso, ...recipientFilter.params, ...recipientFilter.params, ...tags],
    };
  }

  const scope = viewScopePredicate(params.view, "r", includePretend, nowIso);
  const recipientFilter = buildOperatorRequestRecipientFilterSql(params.recipient, {
    tableAlias: "r",
    hasLeadingTagIn: true,
  });
  return {
    sql: `SELECT t.tag AS tag, COUNT(*) AS cnt
      FROM operator_request_tags t
      CROSS JOIN operator_requests r ON r.id = t.requestId
      WHERE t.tag IN (${placeholders})
        AND ${scope.sql}${recipientFilter.clause}${projectFilterR.clause}
      GROUP BY t.tag`,
    params: [...tags, ...scope.params, ...recipientFilter.params, ...projectFilterR.params],
  };
}

function buildInboxTotalCountQuery(params: {
  view: InboxView;
  projectId?: string;
  recipient?: OperatorRequestRecipientFilter;
  includePretend?: boolean;
  nowIso?: string;
}): {
  sql: string;
  params: unknown[];
} {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const includePretend = params.includePretend === true;
  const hasProject = Boolean(params.projectId?.trim());
  const projectFilter = buildOperatorRequestTagFilterSql(
    projectTagFilter(params.projectId, includePretend),
    "operator_requests",
  );
  const recipientFilter = buildOperatorRequestRecipientFilterSql(params.recipient, {
    tableAlias: "operator_requests",
    hasLeadingTagIn: hasProject,
  });
  if (params.view === "bell" || params.view === "waiting") {
    const own = includePretend ? "" : " AND operator_requests.pretend IS NULL";
    if (hasProject) {
      return {
        sql: `SELECT COUNT(*) AS cnt FROM operator_requests
          WHERE ((+operator_requests.status = 'pending' AND (operator_requests.deadline IS NULL OR operator_requests.deadline > ?))
                 OR +operator_requests.noticeUnread = 1)
            AND operator_requests.heldUntil IS NULL${own}${recipientFilter.clause}${projectFilter.clause}`,
        params: [nowIso, ...recipientFilter.params, ...projectFilter.params],
      };
    }
    return {
      sql: `SELECT COUNT(*) AS cnt FROM (
        SELECT id FROM operator_requests
        WHERE status = 'pending' AND heldUntil IS NULL AND (deadline IS NULL OR deadline > ?)${own}${recipientFilter.clause}
        UNION
        SELECT id FROM operator_requests
        WHERE noticeUnread = 1 AND heldUntil IS NULL${own}${recipientFilter.clause}
      )`,
      params: [nowIso, ...recipientFilter.params, ...recipientFilter.params],
    };
  }
  const scope = viewScopePredicate(params.view, "operator_requests", includePretend, nowIso, hasProject);
  return {
    sql: `SELECT COUNT(*) AS cnt FROM operator_requests WHERE ${scope.sql}${recipientFilter.clause}${projectFilter.clause}`,
    params: [...scope.params, ...recipientFilter.params, ...projectFilter.params],
  };
}

/**
 * Build the indexed SQL query for counting unread entries (`noticeUnread = 1`)
 * in an inbox view. Uses the partial index `idx_operator_requests_unread_notices`
 * (and `operator_request_tags` when project-scoped) with zero full-table scans.
 * Exported so EXPLAIN QUERY PLAN tests verify index usage.
 */
export function buildInboxUnreadCountQuery(params: {
  view: InboxView;
  projectId?: string;
  recipient?: OperatorRequestRecipientFilter;
  includePretend?: boolean;
  nowIso?: string;
}): { sql: string; params: unknown[] } {
  if (params.view === "history" || params.view === "alerts-history") {
    return { sql: "SELECT 0 AS cnt", params: [] };
  }
  const nowIso = params.nowIso ?? new Date().toISOString();
  const includePretend = params.includePretend === true;
  const hasProject = Boolean(params.projectId?.trim());
  const projectFilter = buildOperatorRequestTagFilterSql(
    projectTagFilter(params.projectId, includePretend),
    "operator_requests",
  );
  const recipientFilter = buildOperatorRequestRecipientFilterSql(params.recipient, {
    tableAlias: "operator_requests",
    // Suppress the broad recipient index so SQLite drives from the selective partial
    // `idx_operator_requests_unread_notices` index (`WHERE noticeUnread = 1`).
    hasLeadingTagIn: true,
  });
  const own = includePretend ? "" : " AND operator_requests.pretend IS NULL";
  if (params.view === "bell" || params.view === "waiting") {
    return {
      sql: `SELECT COUNT(*) AS cnt FROM operator_requests
        WHERE operator_requests.noticeUnread = 1
          AND operator_requests.heldUntil IS NULL${own}${recipientFilter.clause}${projectFilter.clause}`,
      params: [...recipientFilter.params, ...projectFilter.params],
    };
  }
  const scope = viewScopePredicate(params.view, "operator_requests", includePretend, nowIso, hasProject);
  return {
    sql: `SELECT COUNT(*) AS cnt FROM operator_requests
      WHERE operator_requests.noticeUnread = 1
        AND operator_requests.heldUntil IS NULL
        AND ${scope.sql}${recipientFilter.clause}${projectFilter.clause}`,
    params: [...scope.params, ...recipientFilter.params, ...projectFilter.params],
  };
}

/**
 * Return indexed total + unread + preset + tag facet counts for an inbox view.
 * Never loads inbox rows into JS.
 */
export function countInboxFacets(params: {
  view: InboxView;
  projectId?: string;
  recipient?: OperatorRequestRecipientFilter;
  includePretend?: boolean;
  extraFacetTags?: readonly string[];
  nowIso?: string;
}): InboxFacetCounts {
  const db = getOrchestrationDb();
  const nowIso = params.nowIso ?? new Date().toISOString();

  const totalQuery = buildInboxTotalCountQuery({
    view: params.view,
    projectId: params.projectId,
    recipient: params.recipient,
    includePretend: params.includePretend,
    nowIso,
  });
  const totalRow = db.prepare(totalQuery.sql).get(...sqlParams(...totalQuery.params)) as { cnt?: number } | undefined;
  const total = Number(totalRow?.cnt ?? 0);

  const unreadQuery = buildInboxUnreadCountQuery({
    view: params.view,
    projectId: params.projectId,
    recipient: params.recipient,
    includePretend: params.includePretend,
    nowIso,
  });
  const unreadRow = db.prepare(unreadQuery.sql).get(...sqlParams(...unreadQuery.params)) as
    | { cnt?: number }
    | undefined;
  const unread = Number(unreadRow?.cnt ?? 0);

  const presetFacetTags = INBOX_LIST_PRESETS.map((p) => p.facetTag).filter((t): t is string => Boolean(t));
  const allFacetTags = [...new Set([...presetFacetTags, ...(params.extraFacetTags ?? [])])];

  const facetQuery = buildInboxFacetCountQuery({
    view: params.view,
    facetTags: allFacetTags,
    projectId: params.projectId,
    recipient: params.recipient,
    includePretend: params.includePretend,
    nowIso,
  });
  const facetRows = db.prepare(facetQuery.sql).all(...sqlParams(...facetQuery.params)) as Array<{
    tag: string;
    cnt: number;
  }>;

  const tags: Record<string, number> = {};
  for (const tag of allFacetTags) {
    tags[tag] = 0;
  }
  for (const row of facetRows) {
    tags[row.tag] = Number(row.cnt ?? 0);
  }

  const presets: Record<InboxListPresetId, number> = {
    all: total,
    questions: tags["kind:question"] ?? 0,
    notices: tags["kind:notice"] ?? 0,
    flows: tags["source:flow"] ?? 0,
    agents: tags["source:agent"] ?? 0,
  };

  return { total, unread, presets, tags };
}

/**
 * Query one unified inbox view with optional preset/project/tag filters,
 * backward cursor pagination (`before` / `hasMore` / `nextCursor`), canonical
 * `inboxKind` classification, and optional indexed facet counts.
 */
export function queryInboxView(params: QueryInboxViewParams): QueryInboxViewResult {
  const db = getOrchestrationDb();
  const nowIso = new Date().toISOString();
  const built = buildInboxViewQuery(params, nowIso);
  const rawRows = db.prepare(built.sql).all(...sqlParams(...built.params));
  const hasMore = rawRows.length > built.pageLimit;
  const sliced = hasMore ? rawRows.slice(0, built.pageLimit) : rawRows;
  const mapped = mapOperatorRequestRows(sliced).map(
    (req): ClassifiedOperatorRequest => ({
      ...req,
      inboxKind: classifyInboxItem(req),
    }),
  );
  const last = mapped[mapped.length - 1];
  const nextCursor: (OperatorRequestCursor & { updatedAt?: string }) | null =
    hasMore && last
      ? isUpdatedAtSortedView(params.view)
        ? { createdAt: last.updatedAt, updatedAt: last.updatedAt, id: last.id }
        : { createdAt: last.createdAt, id: last.id }
      : null;

  const counts = params.includeCounts
    ? countInboxFacets({
        view: params.view,
        projectId: params.projectId,
        recipient: params.recipient,
        includePretend: params.includePretend,
        extraFacetTags: params.extraFacetTags,
        nowIso,
      })
    : undefined;

  return {
    requests: mapped,
    hasMore,
    nextCursor,
    ...(counts ? { counts } : {}),
  };
}
