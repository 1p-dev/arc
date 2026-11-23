import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { runSentryOnce } from "./sentry-runner.js";
import {
  seedMainSessionStore,
  setupTelegramHeartbeatPluginRuntimeForTests,
  withTempTelegramHeartbeatSandbox,
} from "./sentry-runner.test-utils.js";

beforeEach(() => {
  setupTelegramHeartbeatPluginRuntimeForTests();
});

describe("heartbeat transcript pruning", () => {
  /** A sentry that runs: every 5 minutes, to telegram, with the main session in this sandbox's store. */
  const sentryConfig = (tmpDir: string, storePath: string): PlayerOneConfig => ({
    agents: { defaults: { workspace: tmpDir, sentry: { every: "5m", target: "telegram" } } },
    channels: { telegram: { allowFrom: ["*"] } },
    session: { store: storePath },
  });
  const sentryDeps = () => ({ telegram: vi.fn().mockResolvedValue({ messageId: "m1", chatId: "155462274" }) });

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
        const transcriptPath = path.join(tmpDir, `${params.sessionId}.jsonl`);
        const originalContent = await createTranscriptWithContent(transcriptPath, params.sessionId);
        const originalSize = (await fs.stat(transcriptPath)).size;

        await seedMainSessionStore(storePath, sentryConfig(tmpDir, storePath), {
          sessionId: params.sessionId,
          lastChannel: "telegram",
          lastProvider: "telegram",
          lastTo: "-100155462274",
        });

        replySpy.mockResolvedValueOnce(params.reply);

        await runSentryOnce({
          agentId: "main",
          reason: "test",
          cfg: sentryConfig(tmpDir, storePath),
          deps: sentryDeps(),
        });
        // The run really asked for a reply: before, this config shape skipped the run and every case passed unrun.
        expect(replySpy).toHaveBeenCalledTimes(1);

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
  // points to cut back, `1p.json` among them. Through the runner, each in a sandbox of its own (a second run in one
  // sandbox is not a fresh sentry): a transcript that grew during an OK run is cut back, and a link in its place is
  // refused, the file it points to keeping what was added to it.
  async function runOkSentryWhileGrowing(params: {
    sessionId: string;
    prepare: (tmpDir: string) => Promise<string>;
  }): Promise<{ grown: string; content: string }> {
    let result: { grown: string; content: string } = { grown: "", content: "" };
    await withTempTelegramHeartbeatSandbox(
      async ({ tmpDir, storePath, replySpy }) => {
        const grown = await params.prepare(tmpDir);
        await seedMainSessionStore(storePath, sentryConfig(tmpDir, storePath), {
          sessionId: params.sessionId,
          lastChannel: "telegram",
          lastProvider: "telegram",
          lastTo: "-100155462274",
        });
        replySpy.mockImplementationOnce(async () => {
          await fs.appendFile(grown, '{"added":true}\n');
          return {
            text: "HEARTBEAT_OK",
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        });
        await runSentryOnce({
          agentId: "main",
          reason: "test",
          cfg: sentryConfig(tmpDir, storePath),
          deps: sentryDeps(),
        });
        // The run really happened, and really grew the file, before the prune.
        expect(replySpy).toHaveBeenCalledTimes(1);
        result = { grown, content: await fs.readFile(grown, "utf-8") };
      },
      { prefix: "player-one-hb-prune-link-" },
    );
    return result;
  }

  it("cuts back a transcript that grew during an OK run", async () => {
    let original = "";
    const { content } = await runOkSentryWhileGrowing({
      sessionId: "test-session-grew",
      prepare: async (tmpDir) => {
        const transcript = path.join(tmpDir, "test-session-grew.jsonl");
        original = await createTranscriptWithContent(transcript, "test-session-grew");
        return transcript;
      },
    });
    expect(content).toBe(original);
  });

  it("never cuts a file back through a link in the transcript's place: 1p.json keeps what was added", async () => {
    const configText = '{"gateway":{"port":18789}}\n';
    const { content } = await runOkSentryWhileGrowing({
      sessionId: "test-session-linked",
      prepare: async (tmpDir) => {
        const configPath = path.join(tmpDir, "1p.json");
        await fs.writeFile(configPath, configText);
        await fs.symlink(configPath, path.join(tmpDir, "test-session-linked.jsonl"));
        return configPath;
      },
    });
    expect(content).toBe(`${configText}{"added":true}\n`);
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
