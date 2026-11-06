import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import "./test-helpers/fast-coding-tools.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_HARNESS_PROVIDER_ID } from "./test-harness/catalog.js";
import { countHeapStringNodesByPrefix } from "./test-helpers/heap-snapshot-strings.js";
import {
  cleanupEmbeddedPiRunnerTestWorkspace,
  createEmbeddedPiRunnerTestWorkspace,
  type EmbeddedPiRunnerTestWorkspace,
} from "./test-helpers/pi-embedded-runner-e2e-fixtures.js";

// Retention regression for the class behind the runtime heap-OOM restarts
// (private-repo/1p/plans/gateway-memory-retention/): a long-running runtime must hold
// memory proportional to what is LIVE, not to what has HAPPENED. The measured
// failure mode was one retained copy of each prompt document per run
// (549 AGENTS.md copies on one tenant); healthy steady state is 1-3.
//
// This test drives several REAL embedded runs (mocked provider stream only)
// through one-shot session keys -- the shape that leaked, because such keys
// never see a rollover clear -- then writes a heap snapshot.
// v8.writeHeapSnapshot performs a full GC before serialising, so every marker
// copy in the snapshot is retained, not garbage. The assertion is that copies
// do NOT scale with the number of runs.
//
// Complements the unit layers: bootstrap-cache.test.ts pins the interning +
// TTL contract, bash-tools.exec.abort-listener-release.test.ts pins the
// settle-coupled abort-listener release (the dominant retainer). This file is
// the class guard that catches whatever nobody thought to unit-test.

// A ceiling against a hang, not a speed bound: the test asserts memory, not
// time. Five runs plus a full heap snapshot take about 68 s and 2 GB on the dev
// box, and ran past 180 s on a 2-CPU battery runner shared with other lanes
// (run 38848258070, runtime-e2e 5/6).
const E2E_TIMEOUT_MS = 360_000;
const RUN_COUNT = 5;
// Interned world: one pooled copy, plus at most a couple of transient holders
// (an in-flight structure the final GC could not collect). The pre-fix
// behaviour scaled with runs; RUN_COUNT stays comfortably above the bound so
// scaling trips the assertion.
const MAX_MARKER_COPIES = 3;

const SNAPSHOT_PATH =
  process.env.RETENTION_PROBE_SNAPSHOT ?? path.join(os.tmpdir(), `retention-regression-${process.pid}.heapsnapshot`);

const AGENTS_MARKER = "# AGENTS.md RETENTION-REGRESSION-MARKER";

// The model is the platform's own test provider, never a catalogue row. This
// file first ran on a config-declared `openai/mock-1`, which no longer resolves,
// so the guard died on "Unknown model: openai/mock-1" before it measured
// anything (battery run 35783009423). The harness provider's ids are fixed by
// the runtime and resolve with its env gate alone. The gate also starts the
// harness's loopback server, but the provider stream stays mocked below, so no
// request reaches it.
const HARNESS_MODEL = "responses-128k";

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
  const piAi = await vi.importActual<typeof import("@earendil-works/pi-ai")>("@earendil-works/pi-ai");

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
    complete: async (model: { api: string; provider: string; id: string }) => buildStopMessage(model),
    completeSimple: async (model: { api: string; provider: string; id: string }) => buildStopMessage(model),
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

describe("memory retention regression", () => {
  let workspace: EmbeddedPiRunnerTestWorkspace | undefined;

  beforeAll(async () => {
    workspace = await createEmbeddedPiRunnerTestWorkspace("retention-regression-");
    // A distinctive AGENTS.md, padded so the content is a real document
    // rather than an internable short string.
    const padding = Array.from(
      { length: 200 },
      (_, i) => `- regression filler line ${i} abcdefghijklmnopqrstuvwxyz`,
    ).join("\n");
    await fs.writeFile(path.join(workspace.workspaceDir, "AGENTS.md"), `${AGENTS_MARKER}\n\n${padding}\n`, "utf-8");
  });

  afterAll(async () => {
    await cleanupEmbeddedPiRunnerTestWorkspace(workspace);
    await fs.rm(SNAPSHOT_PATH, { force: true });
  });

  it(
    "one-shot runs do not accumulate prompt document copies",
    async () => {
      // Stubbed HERE, not in beforeAll: the runtime config sets unstubEnvs, so
      // a stub made in a hook is gone again before the test body runs.
      vi.stubEnv("PLAYER_ONE_TEST_HARNESS_PROVIDER", "1");
      const { runEmbeddedPiAgent } = await import("./pi-embedded-runner.js");
      const cfg = {};

      for (let i = 0; i < RUN_COUNT; i += 1) {
        const sessionFile = path.join(workspace!.agentDir, "sessions", `retention-${i}.jsonl`);
        await fs.mkdir(path.dirname(sessionFile), { recursive: true });
        const result = await runEmbeddedPiAgent({
          sessionId: `retention-session-${i}`,
          sessionKey: `agent:main:subagent:retention-${i}`,
          sessionFile,
          workspaceDir: workspace!.workspaceDir,
          config: cfg,
          prompt: `hello ${i}`,
          provider: TEST_HARNESS_PROVIDER_ID,
          model: HARNESS_MODEL,
          timeoutMs: 15_000,
          agentDir: workspace!.agentDir,
          runId: `run-retention-${i}`,
        });
        expect(result.meta?.error).toBeUndefined();
      }

      await fs.rm(SNAPSHOT_PATH, { force: true });
      const written = v8.writeHeapSnapshot(SNAPSHOT_PATH);
      expect(written).toBe(SNAPSHOT_PATH);

      const counts = countHeapStringNodesByPrefix(SNAPSHOT_PATH, [AGENTS_MARKER]);
      const markerCopies = counts.get(AGENTS_MARKER) ?? 0;

      // Sanity floor: the document must actually be resident (loaded through
      // the real bootstrap path); zero would mean the test went vacuous.
      expect(markerCopies).toBeGreaterThanOrEqual(1);
      // The regression assertion: copies must not scale with RUN_COUNT.
      expect(markerCopies).toBeLessThanOrEqual(MAX_MARKER_COPIES);
    },
    E2E_TIMEOUT_MS,
  );
});
