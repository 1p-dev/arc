import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import "./test-helpers/fast-coding-tools.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanupEmbeddedPiRunnerTestWorkspace,
  createEmbeddedPiRunnerOpenAiConfig,
  createEmbeddedPiRunnerTestWorkspace,
  type EmbeddedPiRunnerTestWorkspace,
} from "./test-helpers/pi-embedded-runner-e2e-fixtures.js";

// Diagnostic probe for the gateway memory-retention investigation
// (planning/gateway-memory-retention/). Drives the REAL embedded attempt path
// (mocked provider stream only) for several one-shot sessions, then writes a
// heap snapshot. v8.writeHeapSnapshot performs a full GC before serialising,
// so any per-run document copy still present in the snapshot is retained, not
// garbage. The snapshot is analysed out-of-band by
// .local/dump-abc/analyze-heap.mjs (retainer chains by string prefix).
//
// Not a regression test yet: it intentionally has no failing assertion on
// retention until the retainer is named and fixed. See plan.md Phase 3.

const E2E_TIMEOUT_MS = 120_000;

const SNAPSHOT_PATH =
  process.env.RETENTION_PROBE_SNAPSHOT ??
  path.join(os.tmpdir(), `retention-probe-${process.pid}.heapsnapshot`);

const AGENTS_MARKER = "# AGENTS.md RETENTION-PROBE-MARKER";

function createMockUsage(input: number, output: number) {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

vi.mock("./pi-api-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pi-api-registry.js")>();
  const piAi =
    await vi.importActual<typeof import("@earendil-works/pi-ai")>("@earendil-works/pi-ai");

  const buildStopMessage = (model: { api: string; provider: string; id: string }) => ({
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "ok" }],
    stopReason: "stop" as const,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: createMockUsage(1, 1),
    timestamp: Date.now(),
  });

  return {
    ...actual,
    complete: async (model: { api: string; provider: string; id: string }) =>
      buildStopMessage(model),
    completeSimple: async (model: { api: string; provider: string; id: string }) =>
      buildStopMessage(model),
    streamSimple: (model: { api: string; provider: string; id: string }) => {
      const stream = piAi.createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: buildStopMessage(model) });
        stream.end();
      });
      return stream;
    },
  };
});

describe("memory retention probe", () => {
  let workspace: EmbeddedPiRunnerTestWorkspace | undefined;

  beforeAll(async () => {
    workspace = await createEmbeddedPiRunnerTestWorkspace("retention-probe-");
    // A distinctive AGENTS.md, padded so its heap string stands out by size.
    const padding = Array.from(
      { length: 200 },
      (_, i) => `- probe filler line ${i} abcdefghijklmnopqrstuvwxyz`,
    ).join("\n");
    await fs.writeFile(
      path.join(workspace.workspaceDir, "AGENTS.md"),
      `${AGENTS_MARKER}\n\n${padding}\n`,
      "utf-8",
    );
  });

  afterAll(async () => {
    await cleanupEmbeddedPiRunnerTestWorkspace(workspace);
  });

  it(
    "runs one-shot sessions and writes a heap snapshot",
    async () => {
      const { runEmbeddedPiAgent } = await import("./pi-embedded-runner.js");
      const cfg = createEmbeddedPiRunnerOpenAiConfig(["mock-1"]);

      for (let i = 0; i < 3; i += 1) {
        const sessionFile = path.join(
          workspace!.agentDir,
          "sessions",
          `retention-${i}.jsonl`,
        );
        await fs.mkdir(path.dirname(sessionFile), { recursive: true });
        const result = await runEmbeddedPiAgent({
          sessionId: `retention-session-${i}`,
          sessionKey: `agent:main:subagent:retention-${i}`,
          sessionFile,
          workspaceDir: workspace!.workspaceDir,
          config: cfg,
          prompt: `hello ${i}`,
          provider: "openai",
          model: "mock-1",
          timeoutMs: 15_000,
          agentDir: workspace!.agentDir,
          runId: `run-retention-${i}`,
        });
        expect(result.meta?.error).toBeUndefined();
      }

      await fs.rm(SNAPSHOT_PATH, { force: true });
      const written = v8.writeHeapSnapshot(SNAPSHOT_PATH);
      expect(written).toBe(SNAPSHOT_PATH);
      const stat = await fs.stat(SNAPSHOT_PATH);
      expect(stat.size).toBeGreaterThan(1_000_000);
    },
    E2E_TIMEOUT_MS,
  );
});
