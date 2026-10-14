import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * [0.3.244 shakedown, abnormality 11] `session_team.tree` carried
 * `description: "Compose five haikus about the sea and save them to a file."`
 * for a job's coordinator chat while `session_index.list` answered for the same
 * chat with no description at all, so the catalogue and the team surface
 * described the same chat two different ways.
 *
 * The description has one source, the session entry, and both surfaces read it
 * through `readChatDescriptions`. The read is bounded to the rows answered
 * with, and micro mode -- the sidebar's own payload -- does not pay for it.
 */

const sessionStoreMocks = vi.hoisted(() => ({
  getMany: vi.fn<(storePath: string, keys: readonly string[]) => Map<string, unknown>>(() => new Map()),
}));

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
      getMany: (storePath: string, keys: readonly string[]) => sessionStoreMocks.getMany(storePath, keys),
    },
  };
});

vi.mock("../../infra/domain-events/publishers.js", () => ({
  emitSessionIndexRead: vi.fn(),
  emitSessionIndexReadScope: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
}));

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

const COORDINATOR = "agent:coordinator:subagent:job-f35eb79c-dbba1ff3";
const WORKER = "agent:writer:subagent:job-f35eb79c-dbba1ff3-16b2d37e";
const DESCRIPTION = "Compose five haikus about the sea and save them to a file.";

let directory = "";

type Response = { ok: boolean; payload: any };

async function list(params: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  const handler = (sessionIndexHandlers as Record<string, (request: unknown) => Promise<void>>)["session_index.list"];
  await handler({
    params,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
  } as never);
  if (!response) {
    throw new Error("session_index.list did not respond");
  }
  return response;
}

function seedRow(sessionKey: string, agentId: string): void {
  const timestamp = "2026-09-16T15:56:54.348Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, title, messageCount, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionKey, `sid-${agentId}`, agentId, DEFAULT_PROJECT_ID, "Write Five Sea Haikus", 12, timestamp, timestamp);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-session-index-description-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  getChatCatalogDb();
  getOrchestrationDb();
  sessionStoreMocks.getMany.mockReset();
  sessionStoreMocks.getMany.mockImplementation((_storePath, keys) => {
    const found = new Map<string, unknown>();
    for (const key of keys) {
      if (key === COORDINATOR) {
        found.set(key, { sessionId: "sid-coordinator", description: DESCRIPTION });
      }
    }
    return found;
  });
  seedRow(COORDINATOR, "coordinator");
  seedRow(WORKER, "writer");
});

afterEach(() => {
  closeChatCatalogDbForTests();
  closeOrchestrationDb();
  setChatCatalogDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("session_index.list and the chat's description", () => {
  it("carries the description the session entry holds, and leaves the row alone when there is none", async () => {
    const response = await list({ sessionKeys: [COORDINATOR, WORKER] });
    expect(response.ok).toBe(true);
    const rows: Record<string, unknown>[] = response.payload.sessions;
    const byKey = new Map(rows.map((row) => [String(row.sessionKey), row]));
    expect(byKey.get(COORDINATOR)?.description).toBe(DESCRIPTION);
    // Nobody described the worker chat, so the field is absent rather than null.
    expect(byKey.get(WORKER)).not.toHaveProperty("description");
  });

  it("reads the store once per agent, for the keys on the page and no others", async () => {
    await list({ sessionKeys: [COORDINATOR, WORKER] });
    const calls = sessionStoreMocks.getMany.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls.map(([storePath]) => storePath).toSorted()).toEqual([
      "/test-state/agents/coordinator/sessions/sessions.json",
      "/test-state/agents/writer/sessions/sessions.json",
    ]);
    expect(calls.flatMap(([, keys]) => [...keys]).toSorted()).toEqual([COORDINATOR, WORKER].toSorted());
  });

  it("does not read the store at all for the sidebar's micro payload", async () => {
    const response = await list({ sessionKeys: [COORDINATOR, WORKER], micro: true });
    expect(response.ok).toBe(true);
    expect(response.payload.sessions[0]).not.toHaveProperty("description");
    expect(sessionStoreMocks.getMany).not.toHaveBeenCalled();
  });
});

describe("session_index.list and the room marker", () => {
  // Beside the description because the same payload rules hold: the micro
  // payload carries a field only when it says something.
  it("carries room and participantCount for a chat other instances are in, and nothing for any other", async () => {
    getChatCatalogDb().prepare("UPDATE session_index SET participantCount = 2 WHERE sessionKey = ?").run(COORDINATOR);

    for (const micro of [true, false]) {
      const response = await list({ sessionKeys: [COORDINATOR, WORKER], micro });
      const byKey = new Map(
        (response.payload.sessions as Record<string, unknown>[]).map((row) => [String(row.sessionKey), row]),
      );
      expect(byKey.get(COORDINATOR)).toMatchObject({ room: "team", participantCount: 2 });
      if (micro) {
        expect(byKey.get(WORKER)).not.toHaveProperty("room");
        expect(byKey.get(WORKER)).not.toHaveProperty("participantCount");
      } else {
        expect(byKey.get(WORKER)).toMatchObject({ room: null, participantCount: 0 });
      }
    }
  });
});
