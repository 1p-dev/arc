import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({}),
}));

vi.mock("../../config/sessions.js", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    resolveStorePath: (_store: string | undefined, options: { agentId: string }) =>
      `/test-state/agents/${options.agentId}/sessions/sessions.json`,
    SessionStore: {
      ...(original.SessionStore as Record<string, unknown>),
      getMany: () => new Map(),
      get: () => undefined,
    },
  };
});

vi.mock("../../infra/domain-events/publishers.js", () => ({
  emitSessionIndexRead: vi.fn(),
  emitSessionIndexReadScope: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
}));

import { applyQueuedMessageLateness } from "../../agents/session-input/queued-message-lateness.js";
import { applyTimerCallbackLateness } from "../../agents/session-input/timer-callback-lateness.js";
import { sessionIndexGet, sessionIndexOnMessage } from "../../chat-catalog/session-index.js";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { sessionIndexHandlers } from "./session-index.js";

const SENT = Date.parse("2026-12-02T10:34:11.520Z");
const DELIVERED = Date.parse("2026-12-02T13:04:03.523Z");
const BOOT = Date.parse("2026-12-02T13:03:44.000Z");
const DUE = Date.parse("2026-11-20T10:18:00.000Z");

let directory = "";

type WireSession = {
  sessionKey: string;
  lastText?: string | null;
  firstText?: string | null;
};

type ResponsePayload = {
  sessions?: WireSession[];
  session?: WireSession | null;
};

type Response = { ok: boolean; payload: ResponsePayload };

async function callHandler(method: string, params: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  const handler = (sessionIndexHandlers as Record<string, (request: unknown) => Promise<void>>)[method];
  await handler({
    params,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload: (payload ?? {}) as ResponsePayload };
    },
  } as never);
  if (!response) {
    throw new Error(`${method} did not respond`);
  }
  return response;
}

function seedRow(sessionKey: string, title: string): void {
  const ts = "2026-12-02T13:04:03.523Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, title, messageCount, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionKey, "sid-1", "main", DEFAULT_PROJECT_ID, title, 1, ts, ts);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-session-index-lateness-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  getChatCatalogDb();
  getOrchestrationDb();
});

afterEach(() => {
  closeChatCatalogDbForTests();
  closeOrchestrationDb();
  setChatCatalogDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("session_index wire reads strip lateness banners before truncating without changing stored rows", () => {
  it("shows the message's own words up to 75 chars in session_index.list, session_index.search, and full text in session_index.get", async () => {
    const sessionKey = "agent:main:aa:late-queued";
    seedRow(sessionKey, "Quarterly billing");

    const messageWords =
      "Please send the updated quarterly invoice to the accounting team before Friday afternoon so they can close the ledger.";
    const delayed = applyQueuedMessageLateness({
      input: {
        kind: "user",
        text: messageWords,
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:billing:main",
          sourceChannel: "webchat",
          sourceTool: "teammate",
        },
      },
      queuedAtMs: SENT,
      nowMs: DELIVERED,
      processStartedAtMs: BOOT,
    }).input.text;

    // Stored as written by sessionIndexOnMessage (also models rows stored before this update).
    sessionIndexOnMessage({ sessionKey, text: delayed, role: "user", agentId: "main" });

    // Stored SQLite data stays untouched.
    const stored = sessionIndexGet(sessionKey);
    expect(stored?.lastText).toContain("[Delayed queued message: sent 2026-12-02T10:34:11.520Z");
    expect(stored?.lastText).toContain(messageWords);

    // session_index.list strips the banner BEFORE cutting at 75 chars.
    const listed = await callHandler("session_index.list", { sessionKeys: [sessionKey] });
    expect(listed.ok).toBe(true);
    const listedRow = listed.payload.sessions?.[0];
    expect(listedRow?.lastText).toBe(`${messageWords.slice(0, 75).trimEnd()}…`);
    expect(listedRow?.lastText).not.toContain("Delayed queued message");

    // session_index.get returns the clean message words without the banner.
    const fetched = await callHandler("session_index.get", { sessionKey });
    expect(fetched.ok).toBe(true);
    expect(fetched.payload.session?.lastText).toBe(messageWords);
    expect(fetched.payload.session?.firstText).toBe(messageWords);

    // session_index.search finds the chat by the message's own words and returns the clean preview.
    const byWords = await callHandler("session_index.search", { query: "quarterly invoice" });
    expect(byWords.ok).toBe(true);
    expect(byWords.payload.sessions).toHaveLength(1);
    expect(byWords.payload.sessions?.[0]?.sessionKey).toBe(sessionKey);
    expect(byWords.payload.sessions?.[0]?.lastText).toBe(`${messageWords.slice(0, 75).trimEnd()}…`);

    // Because stored lastText is unchanged, searching for the runtime line still matches too, and still renders cleanly.
    const byBanner = await callHandler("session_index.search", { query: "Delayed queued message" });
    expect(byBanner.ok).toBe(true);
    expect(byBanner.payload.sessions).toHaveLength(1);
    expect(byBanner.payload.sessions?.[0]?.lastText).toBe(`${messageWords.slice(0, 75).trimEnd()}…`);
  });

  it("strips a late timer callback banner before cutting at 75 chars", async () => {
    const sessionKey = "agent:main:aa:late-timer";
    seedRow(sessionKey, "Deploy check");

    const callbackWords = "Check the deployment health endpoint and confirm all workers are ready.";
    const lateTimer = applyTimerCallbackLateness(
      {
        kind: "system",
        type: "timer-callback",
        text: callbackWords,
        data: { timerId: "t-1", scheduledAtMs: DUE, firedAtMs: DUE + 2_000 },
      },
      DUE + 18 * 60_000,
    ).input.text;

    sessionIndexOnMessage({ sessionKey, text: lateTimer, role: "user", agentId: "main" });

    const listed = await callHandler("session_index.list", { sessionKeys: [sessionKey] });
    expect(listed.ok).toBe(true);
    expect(listed.payload.sessions?.[0]?.lastText).toBe(callbackWords);
    expect(listed.payload.sessions?.[0]?.lastText).not.toContain("Late timer callback");
  });

  it("keeps a person's own text when they quote or paste a non-exact or standalone banner", async () => {
    const midKey = "agent:main:aa:mid-quote";
    const standaloneKey = "agent:main:aa:standalone-paste";
    seedRow(midKey, "Quote chat");
    seedRow(standaloneKey, "Paste chat");

    const quoted =
      "Why did it show [Delayed queued message: sent 2026-12-02T10:34:11.520Z (50 min ago); no gateway restart. Verify it is still current before acting.]?";
    const standalone =
      "[Delayed queued message: sent 2026-12-02T10:34:11.520Z (50 min ago); no gateway restart. Verify it is still current before acting.]";

    sessionIndexOnMessage({ sessionKey: midKey, text: quoted, role: "user", agentId: "main" });
    sessionIndexOnMessage({ sessionKey: standaloneKey, text: standalone, role: "user", agentId: "main" });

    const midRes = await callHandler("session_index.get", { sessionKey: midKey });
    expect(midRes.payload.session?.lastText).toBe(quoted);

    const standaloneRes = await callHandler("session_index.get", { sessionKey: standaloneKey });
    expect(standaloneRes.payload.session?.lastText).toBe(standalone);
  });
});
