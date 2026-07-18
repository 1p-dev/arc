import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import {
  ensureSessionTranscriptHeader,
  loadSessionStore,
  type SessionEntry,
} from "../../config/sessions.js";
import { recordMemoryReminderReply, runMemoryReminderIfNeeded } from "./agent-runner-memory.js";
import {
  DEFAULT_MEMORY_REMINDER_INTERVAL_MS,
  DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
  MEMORY_REMINDER_TEXT,
} from "./memory-reminder.js";
import { persistRunSessionUsage } from "./session-run-accounting.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function createFixture(entry: Omit<SessionEntry, "sessionId" | "sessionFile" | "updatedAt">) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-memory-reminder-"));
  tempDirs.push(dir);
  const sessionKey = "agent:main:test";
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
  await ensureSessionTranscriptHeader({ sessionFile: transcriptPath, sessionId });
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
    cfg: (params?.cfg ?? {}) as OpenClawConfig,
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
        (entry.message?.openclawSystem as { data?: { source?: string } } | undefined)?.data
          ?.source === "memory-reminder",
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
      openclawSystem: {
        type: "system-notice",
        severity: "info",
        rollupKey: "memory:conversation-reminder",
        modelContextLimit: 1,
        data: {
          source: "memory-reminder",
        },
      },
    });
    const stored = loadSessionStore(fixture.storePath)[fixture.sessionKey];
    expect(stored.memoryReminderNextAt).toBe(nowMs + DEFAULT_MEMORY_REMINDER_INTERVAL_MS);
    expect(stored.memoryReminderReplyCount).toBe(0);
    expect(stored.memoryFlushAt).toBeUndefined();
  });

  it("does not write a reminder after an idle interval with one reply", async () => {
    const nowMs = 2_000_000;
    const fixture = await createFixture({
      memoryReminderNextAt: nowMs,
      memoryReminderReplyCount: 1,
    });

    await runReminder(fixture, { nowMs });

    expect(await readReminderMessages(fixture.transcriptPath)).toEqual([]);
    expect(loadSessionStore(fixture.storePath)[fixture.sessionKey]).toMatchObject({
      memoryReminderNextAt: nowMs,
      memoryReminderReplyCount: 1,
    });
  });

  it("starts the interval clock without inserting a reminder on the first turn", async () => {
    const nowMs = 3_000_000;
    const fixture = await createFixture({});

    await runReminder(fixture, { nowMs });

    expect(await readReminderMessages(fixture.transcriptPath)).toEqual([]);
    expect(loadSessionStore(fixture.storePath)[fixture.sessionKey].memoryReminderNextAt).toBe(
      nowMs + DEFAULT_MEMORY_REMINDER_INTERVAL_MS,
    );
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
    expect(loadSessionStore(fixture.storePath)[fixture.sessionKey].memoryReminderReplyCount).toBe(
      3,
    );
  });

  it("does not use the retired transcript-size or prompt settings", async () => {
    const nowMs = 4_000_000;
    const fixture = await createFixture({
      totalTokens: 240_000,
      totalTokensFresh: true,
      contextTokens: 1_000_000,
      memoryReminderReplyCount: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
      memoryReminderNextAt: nowMs + 10_000,
    });

    await runReminder(fixture, {
      nowMs,
      cfg: {
        agents: {
          defaults: {
            compaction: {
              memoryFlush: {
                forceFlushTranscriptBytes: 1,
                prompt: "Pre-compaction memory flush.",
                systemPrompt: "Write MEMORY.md.",
              },
            },
          },
        },
      },
    });

    expect(await readReminderMessages(fixture.transcriptPath)).toEqual([]);
    expect(loadSessionStore(fixture.storePath)[fixture.sessionKey].memoryFlushAt).toBeUndefined();
  });

  it("honors an existing explicit opt-out", async () => {
    const fixture = await createFixture({
      memoryReminderNextAt: 1,
      memoryReminderReplyCount: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
    });

    await runReminder(fixture, {
      cfg: { agents: { defaults: { compaction: { memoryFlush: { enabled: false } } } } },
    });

    expect(await readReminderMessages(fixture.transcriptPath)).toEqual([]);
    expect(loadSessionStore(fixture.storePath)[fixture.sessionKey].memoryReminderReplyCount).toBe(
      DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
    );
  });
});
