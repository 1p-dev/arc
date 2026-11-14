import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PlayerOneConfig } from "../../config/config.js";

export type EmbeddedPiRunnerTestWorkspace = {
  tempRoot: string;
  agentDir: string;
  workspaceDir: string;
};

export async function createEmbeddedPiRunnerTestWorkspace(prefix: string): Promise<EmbeddedPiRunnerTestWorkspace> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const agentDir = path.join(tempRoot, "agent");
  const workspaceDir = path.join(tempRoot, "workspace");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });
  return { tempRoot, agentDir, workspaceDir };
}

/**
 * Connect the openai provider the way the Providers page does: a run takes its
 * key from the agent's auth store and from nowhere else (one-provider-connection,
 * phase 7). The store saves where the runtime reads it, which is the canonical
 * store rather than `agentDir` when the single store is on.
 */
export async function connectEmbeddedPiRunnerOpenAi(agentDir: string): Promise<void> {
  const { saveAuthProfileStore } = await import("../auth-profiles/store.js");
  saveAuthProfileStore(
    {
      version: 1,
      profiles: {
        "openai:default": { type: "api_key", provider: "openai", key: "openai-connection-key" }, // secret-scan-ok: inert fixture
      },
    },
    agentDir,
  );
}

export async function cleanupEmbeddedPiRunnerTestWorkspace(
  workspace: EmbeddedPiRunnerTestWorkspace | undefined,
): Promise<void> {
  if (!workspace) {
    return;
  }
  await fs.rm(workspace.tempRoot, { recursive: true, force: true });
}

export function createEmbeddedPiRunnerOpenAiConfig(modelIds: string[]): PlayerOneConfig {
  return {
    models: {
      providers: {
        openai: {
          api: "openai-responses",
          baseUrl: "https://example.com",
          models: modelIds.map((id) => ({
            id,
            name: `Mock ${id}`,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 16_000,
            maxTokens: 2048,
          })),
        },
      },
    },
  };
}

export async function immediateEnqueue<T>(task: () => Promise<T>): Promise<T> {
  return await task();
}
