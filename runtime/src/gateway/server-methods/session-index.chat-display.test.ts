import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";

/**
 * `session_index.get` carries what the UI needs to draw a chat's messages
 * between agents, read from the chat's own record rather than a catalogue
 * column: the chat's own show, compact or hide, and whether a coding harness
 * started it, where every message always shows.
 */

const entries = vi.hoisted(() => new Map<string, Partial<SessionEntry>>());

vi.mock("../../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({}),
}));

vi.mock("../session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionEntry: (sessionKey: string) => ({ entry: entries.get(sessionKey) }),
}));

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

const OWN_CHAT = "agent:main:aa:own-1";
const HARNESS_CHAT = "agent:main:aa:harness-1";

let directory = "";

async function getRow(sessionKey: string): Promise<Record<string, unknown> | null> {
  let answer: { ok: boolean; payload: { session: Record<string, unknown> | null } } | undefined;
  const handler = (sessionIndexHandlers as Record<string, (request: unknown) => Promise<void>>)["session_index.get"];
  await handler({
    params: { sessionKey },
    respond: (ok: boolean, payload: { session: Record<string, unknown> | null }) => {
      answer = { ok, payload };
    },
  } as never);
  expect(answer?.ok).toBe(true);
  return answer?.payload.session ?? null;
}

function seed(sessionKey: string): void {
  const timestamp = "2026-11-15T10:00:00.000Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionKey, `${sessionKey}-generation`, "main", DEFAULT_PROJECT_ID, "A chat", timestamp, timestamp);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-session-index-display-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  getChatCatalogDb();
  getOrchestrationDb();
  entries.clear();
});

afterEach(() => {
  closeChatCatalogDbForTests();
  closeOrchestrationDb();
  setChatCatalogDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("session_index.get and how a chat draws its messages between agents", () => {
  it("answers the chat's own mode from its record", async () => {
    seed(OWN_CHAT);
    entries.set(OWN_CHAT, { sessionId: "s-1", updatedAt: 1, teamChatDisplay: "hide" });

    expect(await getRow(OWN_CHAT)).toMatchObject({ sessionKey: OWN_CHAT, teamChatDisplay: "hide" });
  });

  it("adds nothing to a chat that follows every chat's value and that no harness started", async () => {
    seed(OWN_CHAT);
    entries.set(OWN_CHAT, { sessionId: "s-1", updatedAt: 1 });

    const row = await getRow(OWN_CHAT);
    expect(row).not.toHaveProperty("teamChatDisplay");
    expect(row).not.toHaveProperty("harnessChat");
  });

  it("marks a chat a coding harness started through MCP", async () => {
    seed(HARNESS_CHAT);
    entries.set(HARNESS_CHAT, { sessionId: "s-2", updatedAt: 1, startedBy: "mcp:ak_laptop" });

    expect(await getRow(HARNESS_CHAT)).toMatchObject({ sessionKey: HARNESS_CHAT, harnessChat: true });
  });

  it("still answers null for a chat the catalogue has never heard of", async () => {
    expect(await getRow("agent:main:aa:no-such-chat")).toBeNull();
  });

  it("carries validated avatarKind and avatarValue for a hidden chat and a chat without messages", async () => {
    const hiddenChat = "agent:main:aa:hidden-chat";
    const emptyChat = "agent:main:aa:empty-chat";
    seed(hiddenChat);
    seed(emptyChat);
    const pairVal = JSON.stringify({ text: "HC", color: "teal" });
    getChatCatalogDb()
      .prepare("UPDATE session_index SET isArchived = 1, avatarKind = 'initials', avatarValue = ? WHERE sessionKey = ?")
      .run(pairVal, hiddenChat);
    getChatCatalogDb()
      .prepare("UPDATE session_index SET messageCount = 0, avatarKind = 'icon', avatarValue = ? WHERE sessionKey = ?")
      .run("lucide:brain", emptyChat);

    expect(await getRow(hiddenChat)).toMatchObject({
      sessionKey: hiddenChat,
      isArchived: true,
      avatarKind: "initials",
      avatarValue: pairVal,
    });
    expect(await getRow(emptyChat)).toMatchObject({
      sessionKey: emptyChat,
      messageCount: 0,
      avatarKind: "icon",
      avatarValue: "lucide:brain",
    });

    // A corrupted stored initials value still answers as automatic letters via chatPictureFields.
    getChatCatalogDb()
      .prepare("UPDATE session_index SET avatarKind = 'initials', avatarValue = ? WHERE sessionKey = ?")
      .run('{"text":"🚀"}', hiddenChat);
    expect(await getRow(hiddenChat)).toMatchObject({
      sessionKey: hiddenChat,
      avatarKind: "initials",
      avatarValue: null,
    });
  });
});
