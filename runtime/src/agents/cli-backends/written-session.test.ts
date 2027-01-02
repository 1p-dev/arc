import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CliBackendConfig } from "../../config/types.js";
import {
  claudeProjectDirSlug,
  createClaudeWrittenSessionProof,
  findClaudeSessionFile,
  hasClaudeConversationRecord,
} from "./claude-written-session.js";
import {
  createCodexWrittenSessionProof,
  extractCodexThreadStartedId,
  findCodexRolloutFile,
  hasCodexSessionMetaRecord,
} from "./codex-written-session.js";

function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("Timed out waiting for written-session proof"));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

describe("CLI backend written-session proofs", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-written-proof-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("claude-cli written-session proof", () => {
    const baseBackend: CliBackendConfig = {
      command: "claude",
      args: ["-p", "--output-format", "json"],
      resumeArgs: ["-p", "--output-format", "json", "--resume", "{sessionId}"],
    };

    it("resolves symlinks, special chars, and hashed long-path project folders", async () => {
      const configDir = path.join(tempDir, "claude-cfg");
      const realWs = path.join(tempDir, "ws_under.dot space");
      const symWs = path.join(tempDir, "ws-symlink");
      fs.mkdirSync(realWs, { recursive: true });
      fs.symlinkSync(realWs, symWs);

      const sid = "11111111-2222-4333-8444-555555555555";
      const canonicalRealWs = fs.realpathSync(realWs);
      const expectedDir = path.join(configDir, "projects", claudeProjectDirSlug(canonicalRealWs));
      fs.mkdirSync(expectedDir, { recursive: true });
      const filePath = path.join(expectedDir, `${sid}.jsonl`);
      fs.writeFileSync(filePath, `${JSON.stringify({ type: "user", sessionId: sid })}\n`);

      expect(await findClaudeSessionFile({ claudeConfigDir: configDir, workspaceDir: symWs, sessionId: sid })).toBe(
        filePath,
      );

      // Long path hashed folder (direct slug differs from folder name on disk).
      const hashedSid = "22222222-2222-4333-8444-555555555555";
      const hashedDir = path.join(configDir, "projects", "-long-truncated-prefix-k8w2vq");
      fs.mkdirSync(hashedDir, { recursive: true });
      const hashedPath = path.join(hashedDir, `${hashedSid}.jsonl`);
      fs.writeFileSync(hashedPath, `${JSON.stringify({ type: "user", sessionId: hashedSid })}\n`);

      expect(
        await findClaudeSessionFile({
          claudeConfigDir: configDir,
          workspaceDir: path.join(tempDir, "a".repeat(220)),
          sessionId: hashedSid,
        }),
      ).toBe(hashedPath);

      // Rejects unsafe path-traversal session ids.
      expect(
        await findClaudeSessionFile({ claudeConfigDir: configDir, workspaceDir: realWs, sessionId: "../escape" }),
      ).toBeUndefined();
    });

    it("requires a complete user or assistant record and rejects empty or queue-op-only files", async () => {
      const sessionFile = path.join(tempDir, "claude-session.jsonl");

      fs.writeFileSync(sessionFile, "");
      expect(await hasClaudeConversationRecord(sessionFile)).toBe(false);

      fs.writeFileSync(
        sessionFile,
        `${JSON.stringify({ type: "queue-operation", operation: "enqueue", sessionId: "sid-1" })}\n`,
      );
      expect(await hasClaudeConversationRecord(sessionFile)).toBe(false);

      // Partial line without trailing newline is not yet complete.
      fs.appendFileSync(sessionFile, JSON.stringify({ type: "user", sessionId: "sid-1" }));
      expect(await hasClaudeConversationRecord(sessionFile)).toBe(false);

      fs.appendFileSync(sessionFile, "\n");
      expect(await hasClaudeConversationRecord(sessionFile)).toBe(true);
    });

    it("falls back to HOME/.claude when CLAUDE_CONFIG_DIR is unset and skips --no-session-persistence", async () => {
      const homeDir = path.join(tempDir, "home");
      const wsDir = path.join(tempDir, "ws");
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(wsDir, { recursive: true });

      const proof = createClaudeWrittenSessionProof(20);
      expect(
        proof.watch({
          backend: { ...baseBackend, args: ["-p", "--no-session-persistence"] },
          sessionId: "33333333-2222-4333-8444-555555555555",
          workspaceDir: wsDir,
          env: { HOME: homeDir },
          onWritten: () => {},
        }),
      ).toBeNull();

      const sid = "44444444-2222-4333-8444-555555555555";
      const proven: string[] = [];
      const watcher = proof.watch({
        backend: baseBackend,
        sessionId: sid,
        workspaceDir: wsDir,
        env: { HOME: homeDir },
        onWritten: (id) => proven.push(id),
      });
      expect(watcher).not.toBeNull();
      try {
        await new Promise((resolve) => setTimeout(resolve, 45));
        expect(proven).toEqual([]);

        const projDir = path.join(homeDir, ".claude", "projects", claudeProjectDirSlug(fs.realpathSync(wsDir)));
        fs.mkdirSync(projDir, { recursive: true });
        fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), `${JSON.stringify({ type: "user", sessionId: sid })}\n`);

        await waitFor(() => proven.length === 1);
        expect(proven).toEqual([sid]);
      } finally {
        watcher?.stop();
      }
    });
  });

  describe("codex-cli written-session proof", () => {
    const baseBackend: CliBackendConfig = {
      command: "codex",
      args: ["exec", "--json"],
      resumeArgs: ["exec", "resume", "{sessionId}"],
    };

    it("extracts thread.started ids only and rejects unsafe path characters", () => {
      expect(extractCodexThreadStartedId('{"type":"turn.started"}')).toBeUndefined();
      expect(extractCodexThreadStartedId('{"type":"thread.started","thread_id":"../bad"}')).toBeUndefined();
      expect(
        extractCodexThreadStartedId('{"type":"thread.started","thread_id":"01a2b31b-1111-7222-8333-444444444444"}'),
      ).toBe("01a2b31b-1111-7222-8333-444444444444");
    });

    it("requires a rollout file on disk with a complete matching session_meta record", async () => {
      const codexHome = path.join(tempDir, "codex-home");
      const now = new Date();
      const dayDir = path.join(
        codexHome,
        "sessions",
        String(now.getFullYear()),
        String(now.getMonth() + 1).padStart(2, "0"),
        String(now.getDate()).padStart(2, "0"),
      );
      fs.mkdirSync(dayDir, { recursive: true });

      const tid = "01a2b31b-aaaa-7bbb-8ccc-dddddddddddd";
      const rolloutPath = path.join(dayDir, `rollout-2026-12-26T17-00-00-${tid}.jsonl`);
      fs.writeFileSync(rolloutPath, "");
      expect(await findCodexRolloutFile({ codexHome, threadId: tid, nowMs: now.getTime() })).toBe(rolloutPath);
      expect(await hasCodexSessionMetaRecord(rolloutPath, tid)).toBe(false);

      // Mismatched payload id does not count.
      fs.writeFileSync(rolloutPath, `${JSON.stringify({ type: "session_meta", payload: { id: "other-tid" } })}\n`);
      expect(await hasCodexSessionMetaRecord(rolloutPath, tid)).toBe(false);

      // Complete matching session_meta record proves the rollout is resumable.
      fs.writeFileSync(rolloutPath, `${JSON.stringify({ type: "session_meta", payload: { id: tid } })}\n`);
      expect(await hasCodexSessionMetaRecord(rolloutPath, tid)).toBe(true);
    });

    it("finds a rollout from the previous day and bounds lookup to the +/-1-day window", async () => {
      const codexHome = path.join(tempDir, "codex-home-window");
      const now = new Date(2026, 11, 26, 12, 0, 0);
      const dayMs = 24 * 60 * 60_000;
      const makeDayDir = (offsetDays: number) => {
        const date = new Date(now.getTime() + offsetDays * dayMs);
        return path.join(
          codexHome,
          "sessions",
          String(date.getFullYear()),
          String(date.getMonth() + 1).padStart(2, "0"),
          String(date.getDate()).padStart(2, "0"),
        );
      };

      const yesterdayDir = makeDayDir(-1);
      fs.mkdirSync(yesterdayDir, { recursive: true });
      const yesterdayTid = "01a2b31b-1111-7bbb-8ccc-dddddddddddd";
      const yesterdayPath = path.join(yesterdayDir, `rollout-2026-12-25T23-59-58-${yesterdayTid}.jsonl`);
      fs.writeFileSync(yesterdayPath, "");

      const olderDir = makeDayDir(-3);
      fs.mkdirSync(olderDir, { recursive: true });
      const olderTid = "01a2b31b-2222-7bbb-8ccc-dddddddddddd";
      fs.writeFileSync(path.join(olderDir, `rollout-2026-12-23T12-00-00-${olderTid}.jsonl`), "");

      expect(await findCodexRolloutFile({ codexHome, threadId: yesterdayTid, nowMs: now.getTime() })).toBe(
        yesterdayPath,
      );
      expect(await findCodexRolloutFile({ codexHome, threadId: olderTid, nowMs: now.getTime() })).toBeUndefined();
    });

    it("waits past session_meta and environment_context until the rollout has a real user message", async () => {
      const homeDir = path.join(tempDir, "codex-user-home");
      fs.mkdirSync(homeDir, { recursive: true });
      const tid = "01a2b31b-1234-7567-89ab-cdef01234567";

      const proof = createCodexWrittenSessionProof(20);
      const proven: string[] = [];
      const watcher = proof.watch({
        backend: baseBackend,
        workspaceDir: tempDir,
        env: { HOME: homeDir },
        onWritten: (id) => proven.push(id),
      });
      expect(watcher).not.toBeNull();
      try {
        watcher?.onStdoutChunk?.(`{"type":"thread.started","thread_id":"${tid}"}\n`);
        await new Promise((resolve) => setTimeout(resolve, 45));
        expect(proven).toEqual([]);

        const now = new Date();
        const dayDir = path.join(
          homeDir,
          ".codex",
          "sessions",
          String(now.getFullYear()),
          String(now.getMonth() + 1).padStart(2, "0"),
          String(now.getDate()).padStart(2, "0"),
        );
        fs.mkdirSync(dayDir, { recursive: true });
        const rolloutPath = path.join(dayDir, `rollout-2026-12-26T17-05-00-${tid}.jsonl`);
        fs.writeFileSync(rolloutPath, "");
        await new Promise((resolve) => setTimeout(resolve, 45));
        expect(proven).toEqual([]);

        // `session_meta` plus Codex's preamble `<environment_context>` user item is still too early.
        fs.writeFileSync(
          rolloutPath,
          [
            JSON.stringify({ type: "session_meta", payload: { id: tid } }),
            JSON.stringify({
              type: "response_item",
              payload: {
                type: "message",
                role: "user",
                content: [
                  { type: "input_text", text: "<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>" },
                ],
              },
            }),
          ].join("\n") + "\n",
        );
        watcher?.onStdoutChunk?.('{"type":"turn.started"}\n');
        await new Promise((resolve) => setTimeout(resolve, 55));
        expect(proven).toEqual([]);

        // Appending Turn 1's actual user message record proves the rollout is ready to resume.
        fs.appendFileSync(
          rolloutPath,
          `${JSON.stringify({
            type: "event_msg",
            payload: { type: "item_completed", item: { type: "UserMessage", content: [] } },
          })}\n`,
        );

        await waitFor(() => proven.length === 1);
        expect(proven).toEqual([tid]);
      } finally {
        watcher?.stop();
      }
    });
  });
});
