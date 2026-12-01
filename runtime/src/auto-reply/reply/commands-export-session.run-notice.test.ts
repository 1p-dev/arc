import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveSessionStore } from "../../config/sessions/store.js";
import type { HandleCommandsParams } from "./commands-types.js";

vi.mock("./commands-system-prompt.js", () => ({
  resolveCommandsSystemPromptBundle: vi.fn(async () => ({
    systemPrompt: "System prompt fixture",
    tools: [],
  })),
}));

import { buildExportSessionReply } from "./commands-export-session.js";

describe("HTML session export run_notice redaction", () => {
  let root = "";
  let prevStateDir: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "export-session-rn-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  });

  afterEach(() => {
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("redacts run_notice results, assistant toolCall args, and compaction URLs in exported HTML while keeping legitimate webhooks", async () => {
    const agentId = "main";
    const sessionKey = "agent:main:main";
    const sessionId = "sess-export-rn";
    const sessionsDir = path.join(root, "state", "agents", agentId, "sessions");
    const workspaceDir = path.join(root, "workspace");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const syntheticLegacySlug = "ExportLegacySynth01234567"; // secret-scan-ok: synthetic fixture
    const syntheticLegacyUrl = `https://arc.example.com/webhooks/${syntheticLegacySlug}`;
    const syntheticRnSlug = "rn_ExportSynth0123456789ab"; // secret-scan-ok: synthetic fixture
    const syntheticRnUrl = `https://arc.example.com/webhooks/${syntheticRnSlug}`;
    const telephonyUrl = "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa";
    const expiresAt = "2026-11-30T14:00:00.000Z";

    const sessionFile = path.join(sessionsDir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: sessionId,
          timestamp: "2026-11-30T09:00:00.000Z",
          cwd: workspaceDir,
        }),
        JSON.stringify({
          type: "message",
          id: "e1",
          parentId: null,
          timestamp: "2026-11-30T09:00:01.000Z",
          message: {
            role: "toolResult",
            toolCallId: "c1",
            toolName: "run_notice",
            content: [{ type: "text", text: JSON.stringify({ status: "ok", url: syntheticLegacyUrl, expiresAt }) }],
            details: { status: "ok", url: syntheticLegacyUrl, expiresAt },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "e2",
          parentId: "e1",
          timestamp: "2026-11-30T09:00:02.000Z",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: `Dispatched ${syntheticRnUrl} beside ${telephonyUrl}` },
              {
                type: "toolCall",
                id: "c2",
                name: "exec",
                arguments: { command: `RUN_ON_NOTIFY_URL=${syntheticRnUrl} bash scripts/runners/run-on.sh` },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "compaction",
          id: "e3",
          parentId: "e2",
          timestamp: "2026-11-30T09:00:03.000Z",
          summary: `Compacted ${syntheticRnUrl} and ${telephonyUrl}`,
          firstKeptEntryId: "e2",
          tokensBefore: 100,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const storePath = path.join(sessionsDir, "sessions.json");
    await saveSessionStore(storePath, {
      [sessionKey]: { sessionId, sessionFile, updatedAt: Date.now() },
    });

    const outHtmlPath = path.join(workspaceDir, "export.html");
    const reply = await buildExportSessionReply({
      agentId,
      sessionKey,
      sessionEntry: { sessionId, sessionFile, updatedAt: Date.now() },
      workspaceDir,
      command: { commandBodyNormalized: `/export-session ${outHtmlPath}` },
    } as unknown as HandleCommandsParams);

    expect(reply.text).toContain("Session exported");
    const html = fs.readFileSync(outHtmlPath, "utf8");
    const match = html.match(/<script id="session-data" type="application\/json">\s*([A-Za-z0-9+/=]+)\s*<\/script>/);
    expect(match).toBeTruthy();
    const decoded = Buffer.from(match![1], "base64").toString("utf8");

    expect(decoded).not.toContain(syntheticLegacySlug);
    expect(decoded).not.toContain(syntheticRnSlug);
    expect(decoded).toContain("[run_notice callback URL redacted]");
    expect(decoded).toContain("RUN_ON_NOTIFY_URL=***");
    expect(decoded).toContain("https://arc.example.com/webhooks/***");
    expect(decoded).toContain(telephonyUrl);
  });
});
