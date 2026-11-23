import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveMainSessionKey } from "../config/sessions.js";
import { runSentryOnce } from "./sentry-runner.js";
import {
  seedSessionStore,
  setupTelegramHeartbeatPluginRuntimeForTests,
  withTempTelegramHeartbeatSandbox,
} from "./sentry-runner.test-utils.js";

beforeEach(() => {
  setupTelegramHeartbeatPluginRuntimeForTests();
});

describe("heartbeat transcript pruning", () => {
  async function createTranscriptWithContent(transcriptPath: string, sessionId: string) {
    const header = {
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd: process.cwd(),
    };
    const existingContent = `${JSON.stringify(header)}\n{"role":"user","content":"Hello"}\n{"role":"assistant","content":"Hi there"}\n`;
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
    await fs.writeFile(transcriptPath, existingContent);
    return existingContent;
  }

  async function runTranscriptScenario(params: {
    sessionId: string;
    reply: {
      text: string;
      usage: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
      };
    };
    expectPruned: boolean;
  }) {
    await withTempTelegramHeartbeatSandbox(
      async ({ tmpDir, storePath, replySpy }) => {
        const sessionKey = resolveMainSessionKey(undefined);
        const transcriptPath = path.join(tmpDir, `${params.sessionId}.jsonl`);
        const originalContent = await createTranscriptWithContent(transcriptPath, params.sessionId);
        const originalSize = (await fs.stat(transcriptPath)).size;

        await seedSessionStore(storePath, sessionKey, {
          sessionId: params.sessionId,
          lastChannel: "telegram",
          lastProvider: "telegram",
          lastTo: "user123",
        });

        replySpy.mockResolvedValueOnce(params.reply);

        const cfg = {
          version: 1,
          model: "test-model",
          agent: { workspace: tmpDir },
          sessionStore: storePath,
          channels: { telegram: {} },
        } as unknown as PlayerOneConfig;

        await runSentryOnce({
          agentId: undefined,
          reason: "test",
          cfg,
          deps: { sendTelegram: vi.fn() },
        });

        const finalSize = (await fs.stat(transcriptPath)).size;
        if (params.expectPruned) {
          const finalContent = await fs.readFile(transcriptPath, "utf-8");
          expect(finalContent).toBe(originalContent);
          expect(finalSize).toBe(originalSize);
          return;
        }
        expect(finalSize).toBeGreaterThanOrEqual(originalSize);
      },
      { prefix: "player-one-hb-prune-" },
    );
  }

  // #169 (re-review): the prune stat'ed and truncated by path, so a link in the transcript's place had the file it
  // points to cut back, `1p.json` among them. Through the runner: a transcript that grew during an OK run is cut back,
  // and a link in its place is refused, the file it points to keeping what was added to it.
  it("cuts back a transcript that grew during an OK run, and never a file through a link in its place", async () => {
    await withTempTelegramHeartbeatSandbox(
      async ({ tmpDir, storePath, replySpy }) => {
        const sessionKey = resolveMainSessionKey(undefined);
        const okReply = {
          text: "HEARTBEAT_OK",
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
        const cfg = {
          version: 1,
          model: "test-model",
          agent: { workspace: tmpDir },
          sessionStore: storePath,
          channels: { telegram: {} },
        } as unknown as PlayerOneConfig;
        const seed = async (sessionId: string) =>
          await seedSessionStore(storePath, sessionKey, {
            sessionId,
            lastChannel: "telegram",
            lastProvider: "telegram",
            lastTo: "user123",
          });

        const grewId = "test-session-grew";
        const grewPath = path.join(tmpDir, `${grewId}.jsonl`);
        const original = await createTranscriptWithContent(grewPath, grewId);
        await seed(grewId);
        replySpy.mockImplementationOnce(async () => {
          await fs.appendFile(grewPath, '{"role":"user","content":"ping"}\n');
          return okReply;
        });
        await runSentryOnce({ agentId: undefined, reason: "test", cfg, deps: { sendTelegram: vi.fn() } });
        expect(await fs.readFile(grewPath, "utf-8")).toBe(original);

        const configPath = path.join(tmpDir, "1p.json");
        const configText = '{"gateway":{"port":18789}}\n';
        await fs.writeFile(configPath, configText);
        const linkedId = "test-session-linked";
        await fs.symlink(configPath, path.join(tmpDir, `${linkedId}.jsonl`));
        await seed(linkedId);
        replySpy.mockImplementationOnce(async () => {
          await fs.appendFile(configPath, '{"added":true}\n');
          return okReply;
        });
        await runSentryOnce({ agentId: undefined, reason: "test", cfg, deps: { sendTelegram: vi.fn() } });
        expect(await fs.readFile(configPath, "utf-8")).toBe(`${configText}{"added":true}\n`);
      },
      { prefix: "player-one-hb-prune-link-" },
    );
  });

  it("prunes transcript when sentry returns HEARTBEAT_OK", async () => {
    await runTranscriptScenario({
      sessionId: "test-session-prune",
      reply: {
        text: "HEARTBEAT_OK",
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      expectPruned: true,
    });
  });

  it("prunes transcript when sentry returns the SENTRY_ACK compatibility alias", async () => {
    await runTranscriptScenario({
      sessionId: "test-session-prune-ack",
      reply: {
        text: "SENTRY_ACK",
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      expectPruned: true,
    });
  });

  it("does not prune transcript when sentry returns meaningful content", async () => {
    await runTranscriptScenario({
      sessionId: "test-session-no-prune",
      reply: {
        text: "Alert: Something needs your attention!",
        usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      expectPruned: false,
    });
  });
});
