import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { ensureSessionTranscriptHeader, loadSessionStore, type SessionEntry } from "../../config/sessions.js";
import type { SessionPin } from "../../config/sessions/types.js";
import { PIN_FILE_WARNING_BYTES } from "../../sessions/session-pins.js";
import { recordMemoryReminderReply, runMemoryReminderIfNeeded } from "./agent-runner-memory.js";
import {
  DEFAULT_MEMORY_REMINDER_INITIAL_DELAY_MS,
  DEFAULT_MEMORY_REMINDER_REPEAT_INTERVAL_MS,
  DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
  MEMORY_REMINDER_TEXT,
} from "./memory-reminder.js";
import { persistRunSessionUsage } from "./session-run-accounting.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function createFixture(
  entry: Omit<SessionEntry, "sessionId" | "sessionFile" | "updatedAt">,
  sessionKey = "agent:main:test",
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-memory-reminder-"));
  tempDirs.push(dir);
  const sessionId = "memory-reminder-session";
  const sessionFile = "memory-reminder-session.jsonl";
  const transcriptPath = path.join(dir, sessionFile);
  const storePath = path.join(dir, "sessions.json");
  const sessionEntry: SessionEntry = {
    sessionId,
    sessionFile,
    updatedAt: 1,
    ...entry,
  };
  const sessionStore = { [sessionKey]: sessionEntry };
  await fs.writeFile(storePath, JSON.stringify(sessionStore), "utf-8");
  await ensureSessionTranscriptHeader({
    sessionFile: transcriptPath,
    sessionId,
  });
  return {
    sessionEntry,
    sessionFile,
    sessionId,
    sessionKey,
    sessionStore,
    storePath,
    transcriptPath,
  };
}

async function runReminder(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  params?: { cfg?: Record<string, unknown>; nowMs?: number },
) {
  return await runMemoryReminderIfNeeded({
    cfg: (params?.cfg ?? {}) as PlayerOneConfig,
    provider: "anthropic",
    sessionId: fixture.sessionId,
    sessionFile: fixture.sessionFile,
    sessionEntry: fixture.sessionEntry,
    sessionStore: fixture.sessionStore,
    sessionKey: fixture.sessionKey,
    storePath: fixture.storePath,
    isSentry: false,
    nowMs: params?.nowMs ?? 1_000_000,
  });
}

async function readReminderMessages(transcriptPath: string) {
  return (await fs.readFile(transcriptPath, "utf-8"))
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { message?: Record<string, unknown> })
    .filter(
      (entry) =>
        (entry.message?.playerOneSystem as { data?: { source?: string } } | undefined)?.data?.source ===
        "memory-reminder",
    );
}

describe("runMemoryReminderIfNeeded", () => {
  it("writes one provider-legal typed system entry when both gates are met", async () => {
    const nowMs = 1_000_000;
    const fixture = await createFixture({
      memoryReminderNextAt: nowMs,
      memoryReminderReplyCount: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
    });

    await runReminder(fixture, { nowMs });

    const reminders = await readReminderMessages(fixture.transcriptPath);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.message).toMatchObject({
      role: "user",
      content: `[system] ${MEMORY_REMINDER_TEXT}`,
      provenance: { kind: "internal_system" },
      idempotencyKey: `memory-reminder:${nowMs}`,
      playerOneSystem: {
        type: "system-notice",
        severity: "info",
        rollupKey: "memory:conversation-reminder",
        modelContextLimit: 1,
        data: {
          source: "memory-reminder",
        },
      },
    });
    const stored = loadSessionStore(fixture.storePath, "test")[fixture.sessionKey];
    expect(stored.memoryReminderNextAt).toBe(nowMs + DEFAULT_MEMORY_REMINDER_REPEAT_INTERVAL_MS);
    expect(stored.memoryReminderReplyCount).toBe(0);
  });

  it("does not write a reminder after an idle interval with one reply", async () => {
    const nowMs = 2_000_000;
    const fixture = await createFixture({
      memoryReminderNextAt: nowMs,
      memoryReminderReplyCount: 1,
    });

    await runReminder(fixture, { nowMs });

    expect(await readReminderMessages(fixture.transcriptPath)).toEqual([]);
    expect(loadSessionStore(fixture.storePath, "test")[fixture.sessionKey]).toMatchObject({
      memoryReminderNextAt: nowMs,
      memoryReminderReplyCount: 1,
    });
  });

  it("starts the interval clock without inserting a reminder on the first turn", async () => {
    const nowMs = 3_000_000;
    const fixture = await createFixture({});

    await runReminder(fixture, { nowMs });

    expect(await readReminderMessages(fixture.transcriptPath)).toEqual([]);
    expect(loadSessionStore(fixture.storePath, "test")[fixture.sessionKey].memoryReminderNextAt).toBe(
      nowMs + DEFAULT_MEMORY_REMINDER_INITIAL_DELAY_MS,
    );
  });

  it("skips conversation-memory reminders for passthrough sessions", async () => {
    const nowMs = 3_500_000;
    const fixture = await createFixture(
      {
        memoryReminderNextAt: nowMs,
        memoryReminderReplyCount: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
      },
      "agent:passthrough:openai:memory-reminder",
    );

    const result = await runReminder(fixture, { nowMs });

    expect(result).toBe(fixture.sessionEntry);
    expect(await readReminderMessages(fixture.transcriptPath)).toEqual([]);
    expect(loadSessionStore(fixture.storePath, "test")[fixture.sessionKey]).toMatchObject({
      memoryReminderNextAt: nowMs,
      memoryReminderReplyCount: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
    });
  });

  it("counts completed replies without creating a transcript entry", async () => {
    const fixture = await createFixture({ memoryReminderReplyCount: 2 });

    recordMemoryReminderReply({
      cfg: {},
      provider: "anthropic",
      sessionEntry: fixture.sessionEntry,
      sessionStore: fixture.sessionStore,
      sessionKey: fixture.sessionKey,
      isSentry: false,
    });
    await persistRunSessionUsage({
      storePath: fixture.storePath,
      sessionKey: fixture.sessionKey,
      modelUsed: "claude-opus-4-8",
      incrementMemoryReminderReply: true,
    });

    expect(await readReminderMessages(fixture.transcriptPath)).toEqual([]);
    expect(loadSessionStore(fixture.storePath, "test")[fixture.sessionKey].memoryReminderReplyCount).toBe(3);
  });

  it("appends a one-line trim prompt when a pinned file exceeds 16 KB without modifying the file", async () => {
    const nowMs = 4_000_000;
    const workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-memory-pins-")));
    tempDirs.push(workspace);
    await fs.mkdir(path.join(workspace, "arc"), { recursive: true });
    const bigBody = "w".repeat(20 * 1024);
    const bigPath = path.join(workspace, "arc", "WORKING.md");
    await fs.writeFile(bigPath, bigBody, "utf-8");

    const pins: SessionPin[] = [
      { id: "file:11111111", kind: "file", value: "arc/WORKING.md", by: { sessionKey: "agent:main:test" }, at: 1 },
    ];
    const fixture = await createFixture({
      memoryReminderNextAt: nowMs,
      memoryReminderReplyCount: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
      spawnedWorkspaceDir: workspace,
      pins,
    });

    await runReminder(fixture, { nowMs });

    const reminders = await readReminderMessages(fixture.transcriptPath);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.message?.content).toBe(
      `[system] ${MEMORY_REMINDER_TEXT}\nPinned over 16 KB: arc/WORKING.md (20 KB). If it is yours, trim it in this turn: keep live state, move older material to an archive file beside it, or unpin it and search for it instead. If someone else owns it, tell them.`,
    );
    expect(await fs.readFile(bigPath, "utf-8")).toBe(bigBody);
  });

  it("appends a one-line trim prompt for oversized pinned text and lists multiple oversized pins largest-first", async () => {
    const nowMs = 4_500_000;
    const workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-memory-pins-")));
    tempDirs.push(workspace);
    await fs.mkdir(path.join(workspace, "arc"), { recursive: true });
    await fs.writeFile(path.join(workspace, "arc", "WORKING.md"), "w".repeat(36 * 1024), "utf-8");

    const pins: SessionPin[] = [
      { id: "file:11111111", kind: "file", value: "arc/WORKING.md", by: { sessionKey: "agent:main:test" }, at: 1 },
      {
        id: "text:22222222",
        kind: "text",
        value: "r".repeat(37 * 1024),
        by: { sessionKey: "agent:main:test" },
        at: 2,
      },
    ];
    const fixture = await createFixture({
      memoryReminderNextAt: nowMs,
      memoryReminderReplyCount: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
      spawnedWorkspaceDir: workspace,
      pins,
    });

    await runReminder(fixture, { nowMs });

    const reminders = await readReminderMessages(fixture.transcriptPath);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.message?.content).toBe(
      `[system] ${MEMORY_REMINDER_TEXT}\nPinned over 16 KB: text:22222222 (37 KB), arc/WORKING.md (36 KB). If they are yours, trim them in this turn: keep live state, move older material to an archive file beside each, or unpin them and search for them instead. If someone else owns them, tell their owners.`,
    );
  });

  it("adds nothing to the reminder when pinned files and texts are within the 16 KB limit", async () => {
    const nowMs = 5_000_000;
    const workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-memory-pins-")));
    tempDirs.push(workspace);
    await fs.mkdir(path.join(workspace, "arc"), { recursive: true });
    await fs.writeFile(path.join(workspace, "arc", "SMALL.md"), "s".repeat(4 * 1024), "utf-8");
    await fs.writeFile(path.join(workspace, "arc", "AT-LIMIT.md"), "a".repeat(PIN_FILE_WARNING_BYTES), "utf-8");

    const pins: SessionPin[] = [
      { id: "file:11111111", kind: "file", value: "arc/SMALL.md", by: { sessionKey: "agent:main:test" }, at: 1 },
      { id: "file:22222222", kind: "file", value: "arc/AT-LIMIT.md", by: { sessionKey: "agent:main:test" }, at: 2 },
      { id: "text:33333333", kind: "text", value: "short note", by: { sessionKey: "agent:main:test" }, at: 3 },
      { id: "skill:handbook", kind: "skill", value: "handbook", by: { sessionKey: "agent:main:test" }, at: 4 },
    ];
    const fixture = await createFixture({
      memoryReminderNextAt: nowMs,
      memoryReminderReplyCount: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
      spawnedWorkspaceDir: workspace,
      pins,
    });

    await runReminder(fixture, { nowMs });

    const reminders = await readReminderMessages(fixture.transcriptPath);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.message?.content).toBe(`[system] ${MEMORY_REMINDER_TEXT}`);
  });
});
