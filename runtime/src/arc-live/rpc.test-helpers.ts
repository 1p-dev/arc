import type { OperatorRequest } from "../channels/operator/registry.js";
import type { SessionTeamRow } from "../chat-catalog/session-team.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../gateway/protocol/client-info.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { entry, memoryJournal } from "../journal/journal.test-helpers.js";
import type { NewJournalEntry } from "../journal/store.js";
import type { ArcLiveDeps } from "./deps.js";

/**
 * A small arc for the live arc's method tests: main at the top, a manager
 * leading arc-ui with a specialist and a worker under it, as the team tree
 * returns them, and a journal on its own in-memory database.
 */

export const KEYS = {
  main: "agent:main:main",
  mgr: "agent:main:subagent:mgr",
  rk: "agent:main:subagent:rk",
  w1: "agent:main:subagent:w1",
} as const;

export const DIVISION = "arc-ui-000000000000";

export function teamRow(key: string, fields: Partial<SessionTeamRow> = {}): SessionTeamRow {
  return {
    key,
    agentId: "main",
    childKeys: [],
    role: fields.parentKey ? "child" : "root",
    depth: 0,
    rootKey: KEYS.main,
    lastActiveAt: null,
    messageCount: 0,
    firstText: null,
    ...fields,
  };
}

export const ROWS: SessionTeamRow[] = [
  teamRow(KEYS.main, { displayName: "Ship the app", lastActiveAt: "2026-11-20T09:00:00.000Z" }),
  teamRow(KEYS.mgr, {
    parentKey: KEYS.main,
    depth: 1,
    label: "ui-manager",
    sessionRole: "manager",
    arcTeam: DIVISION,
    arcTeamsLed: [DIVISION],
    status: "running",
    statusLine: "assigning the login form",
  }),
  teamRow(KEYS.rk, {
    parentKey: KEYS.mgr,
    depth: 2,
    label: "ui-records",
    sessionRole: "specialist",
    arcTeam: DIVISION,
  }),
  teamRow(KEYS.w1, {
    parentKey: KEYS.mgr,
    depth: 2,
    label: "login-form",
    sessionRole: "worker",
    arcTeam: DIVISION,
    status: "done",
    haltedAt: 5,
  }),
];

let requestCount = 0;

/** A question in the operator inbox, asked from a chat in the arc and still waiting. */
export function inboxRequest(fields: Partial<OperatorRequest> = {}): OperatorRequest {
  requestCount += 1;
  const createdAt = new Date(Date.UTC(2026, 10, 24, 10, 0, requestCount)).toISOString();
  return {
    id: `req-${requestCount}`,
    token: "token-for-tests", // secret-scan-ok -- a made-up value
    question: `Question ${requestCount}?`,
    source: { kind: "agent", agentId: "main", sessionKey: KEYS.w1 },
    urgency: "normal",
    channels: ["in-app"],
    status: "pending",
    revision: 1,
    createdAt,
    updatedAt: createdAt,
    ...fields,
  };
}

export async function liveDeps(
  journal: Array<Partial<NewJournalEntry>> = [],
  options: {
    rows?: SessionTeamRow[];
    truncated?: boolean;
    requests?: OperatorRequest[];
    /** The project ids the config names as pretend, and each project's newest lead chat. */
    pretend?: string[];
    newestChats?: Record<string, string>;
    /** The top chat of the newest arc that is not a pretend one. */
    newestArc?: string;
    /** The chats filed in a pretend project, and the request ids raised from them. */
    pretendChats?: string[];
    pretendRequests?: string[];
    /** The pretend setting was dropped at boot and not set again. */
    notSetUp?: boolean;
  } = {},
) {
  const { db, store } = memoryJournal();
  for (const row of journal) {
    await store.append(entry(row));
  }
  const asked: Array<{ sessionKey: string; limit: number }> = [];
  const inboxReads: number[] = [];
  const rows = options.rows ?? ROWS;
  const deps: ArcLiveDeps = {
    readTree: (sessionKey, limit) => {
      asked.push({ sessionKey, limit });
      return rows.some((row) => row.key === sessionKey)
        ? { rootKey: KEYS.main, rows, truncated: options.truncated ?? false }
        : { rootKey: sessionKey, rows: [], truncated: false };
    },
    chatKnown: (sessionKey) => rows.some((row) => row.key === sessionKey),
    journalDb: () => db,
    records: () => Promise.reject(new Error("this test reads no record repo")),
    pendingRequests: (limit, includePretend) => {
      inboxReads.push(limit);
      return (options.requests ?? [])
        .filter((request) => includePretend || !(options.pretendRequests ?? []).includes(request.id))
        .slice(0, limit);
    },
    isPretendChat: (sessionKey) => (options.pretendChats ?? []).includes(sessionKey),
    isPretendProject: (projectId) => (options.pretend ?? []).includes(projectId),
    pretendSettingNotSetUp: () => options.notSetUp === true,
    newestChatOf: (projectId) => options.newestChats?.[projectId] ?? null,
    newestArcChat: () => options.newestArc ?? null,
  };
  return { deps, asked, inboxReads };
}

export const dashboard = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: {
      id: GATEWAY_CLIENT_IDS.WEBCHAT_UI,
      version: "4.0.40",
      platform: "test",
      mode: GATEWAY_CLIENT_MODES.WEBCHAT,
    },
  },
};

export const backendTool = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      version: "4.0.40",
      platform: "test",
      mode: GATEWAY_CLIENT_MODES.BACKEND,
      displayName: "plugin",
    },
  },
};

/** Call one handler and hand back what it answered. */
export async function call(
  handlers: GatewayRequestHandlers,
  method: string,
  params: unknown,
  client: unknown = dashboard,
) {
  const answers: Array<{ ok: boolean; payload: unknown; error: unknown }> = [];
  const handler = handlers[method];
  if (!handler) {
    throw new Error(`no handler for ${method}`);
  }
  await handler({
    params: params as Record<string, unknown>,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      answers.push({ ok, payload, error });
    },
    client,
  } as unknown as Parameters<typeof handler>[0]);
  if (answers.length !== 1) {
    throw new Error(`${method} answered ${answers.length} times`);
  }
  return answers[0] as {
    ok: boolean;
    payload: Record<string, unknown>;
    error: { message?: string; details?: unknown };
  };
}
