import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeUsageDb, setUsageDbPathForTests } from "../../gateway/usage-db/database.js";
import { recordSessionTurn } from "../../gateway/usage-db/session-turns.js";
import { recordUsageEvent } from "../../gateway/usage-db/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { handleUsageCommand } from "./commands-session.js";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("/usage cost command (T-4bb04879d29b)", () => {
  let root = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "commands-session-usage-cost-"));
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    setUsageDbPathForTests(path.join(root, "usage.db"));
    migratePlayerOneDb(getPlayerOneDb());
  });

  afterEach(() => {
    closePlayerOneDb();
    closeUsageDb();
    setPlayerOneDbPathForTests(null);
    setUsageDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reads Today and Last 30d totals from usage.db rollups while keeping per-session detail from the transcript", async () => {
    const now = Date.now();
    const sessionFile = path.join(root, "current-session.jsonl");
    fs.writeFileSync(
      sessionFile,
      JSON.stringify({
        type: "message",
        timestamp: new Date(now).toISOString(),
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5",
          usage: {
            input: 100,
            output: 50,
            totalTokens: 150,
            cost: { total: 0.03 },
          },
        },
      }),
      "utf-8",
    );

    // Record today's turn + an earlier turn inside 30d + an out-of-window turn + a proxy call.
    recordSessionTurn({
      sessionKey: "agent:main:current",
      messageId: "m-today",
      message: {
        role: "assistant",
        model: "anthropic/claude-opus-5",
        usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } },
        timestamp: now,
      },
    });
    recordSessionTurn({
      sessionKey: "agent:main:earlier",
      messageId: "m-5d",
      message: {
        role: "assistant",
        model: "anthropic/claude-opus-5",
        usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } },
        timestamp: now - 5 * DAY_MS,
      },
    });
    recordSessionTurn({
      sessionKey: "agent:main:old",
      messageId: "m-45d",
      message: {
        role: "assistant",
        model: "anthropic/claude-opus-5",
        usage: { input: 999, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 1.0 } },
        timestamp: now - 45 * DAY_MS,
      },
    });
    recordUsageEvent({
      source: "proxy-call",
      subjectId: "ak_partner",
      model: "openai/gpt-5",
      tokens: { input: 5_000, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 9.0 },
    });

    const result = await handleUsageCommand(
      {
        cfg: {},
        agentId: "main",
        sessionKey: "agent:main:current",
        sessionEntry: { sessionId: "current", sessionFile, updatedAt: now },
        command: {
          channel: "webchat",
          commandBodyNormalized: "/usage cost",
          isAuthorizedSender: true,
          senderId: "operator",
        },
      } as unknown as Parameters<typeof handleUsageCommand>[0],
      true,
    );

    expect(result?.shouldContinue).toBe(false);
    const text = result?.reply?.text ?? "";
    expect(text).toContain("Session $0.03");
    expect(text).toContain("150 tokens");
    expect(text).toContain("Today (UTC) $0.02");
    expect(text).toContain("Last 30d (UTC) $0.07");
  });
});
