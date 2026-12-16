import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HelperChoice } from "../../agents/routing/helper-model.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { Candidate } from "../context-search-candidates.js";
import { groupCandidates, judgeGroups } from "./groups.js";
import { createHydratedJudge } from "./judge.runtime.js";

// Per-slice thread-CPU backstop against a gross CPU spin in one turn. The
// structural checks below (maxInFlight, yields, maxFetchesInSingleTurn) are
// what catch a synchronous burst or a serial fan-out: at this fixture's size a
// burst of every part costs no more CPU than the normal first slice, which
// plans all four groups at once (about 130-210 ms alone). Thread CPU leaves out
// time the OS deschedules the thread, but not same-thread GC and JIT, and both
// grow under whole-tree load (219 ms seen in a gate), so the limit keeps about
// three times the normal cost as headroom.
const MAX_SLICE_CPU_MS = 600;
// Generous active event-loop utilization backstop: catches multi-second
// synchronous blocking waits that thread CPU does not count, while leaving
// headroom for CFS throttling mid-slice on shared build slots.
const MAX_SLICE_ELU_BACKSTOP_MS = 2_000;
// Single escape-hatch timeout if a serial regression stops in-flight fetches
// from reaching expectedParts; stays below RANKER_DEADLINE_MS.judgement (3 s)
// so a serial loop fails cleanly on maxInFlight rather than timing out.
const SERIAL_FALLBACK_MS = 2_000;

type FanoutCooperationMeasurement<T> = {
  result: T;
  maxSliceCpuMs: number;
  maxSliceEluMs: number;
  yields: number;
};

/**
 * Measures event-loop cooperation during hydrated judge fan-out without
 * wall-clock lag checks (which include OS preemption under shared box load):
 * - `yields`: exact `setImmediate` yields scheduled between part dispatches.
 * - `onTurnBoundary`: called when each yielded turn starts so callers can
 *   verify no multi-part group coalesces parts into one synchronous turn.
 * - `maxSliceCpuMs`: worst thread CPU (user + system) burned between yield
 *   boundaries or 10 ms ticks; it leaves out OS descheduling but still counts
 *   same-thread GC and JIT work, which grows under load.
 * - `maxSliceEluMs`: worst active event-loop utilization delta between samples.
 */
async function measureFanoutCooperation<T>(
  work: () => Promise<T>,
  onTurnBoundary: () => void,
): Promise<FanoutCooperationMeasurement<T>> {
  let yields = 0;
  let lastCpu = process.threadCpuUsage();
  let lastElu = performance.eventLoopUtilization();
  let maxSliceCpuMs = 0;
  let maxSliceEluMs = 0;

  const sample = () => {
    const cpu = process.threadCpuUsage();
    const cpuMs = (cpu.user - lastCpu.user + (cpu.system - lastCpu.system)) / 1_000;
    lastCpu = cpu;
    if (cpuMs > maxSliceCpuMs) {
      maxSliceCpuMs = cpuMs;
    }

    const elu = performance.eventLoopUtilization();
    const eluMs = performance.eventLoopUtilization(elu, lastElu).active;
    lastElu = elu;
    if (eluMs > maxSliceEluMs) {
      maxSliceEluMs = eluMs;
    }
  };

  const nativeSetImmediate = globalThis.setImmediate;
  const immediateSpy = vi.spyOn(globalThis, "setImmediate").mockImplementation(((
    callback: (...args: unknown[]) => void,
    ...args: unknown[]
  ) => {
    yields += 1;
    return nativeSetImmediate(
      (...cbArgs: unknown[]) => {
        sample();
        onTurnBoundary();
        callback(...cbArgs);
      },
      ...args,
    );
  }) as unknown as typeof setImmediate);

  const interval = setInterval(() => {
    sample();
  }, 10);

  try {
    const result = await work();
    sample();
    return { result, maxSliceCpuMs, maxSliceEluMs, yields };
  } finally {
    clearInterval(interval);
    immediateSpy.mockRestore();
  }
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

function makeCandidate(kind: Candidate["kind"], id: string, text: string, sizeBytes?: number): Candidate {
  return {
    kind,
    id,
    label: id,
    text,
    source: "test",
    sources: ["test"],
    budgetSource: "test",
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

async function setupMultiAccountStateDir(): Promise<{ dir: string; agentDir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "t1208-fanout-loop-"));
  tempDirs.push(dir);
  const agentDir = path.join(dir, "agents", "main", "agent");
  await fs.mkdir(agentDir, { recursive: true });
  const profiles: Record<string, unknown> = {
    "typesafe:default": {
      type: "api_key",
      provider: "typesafe",
      key: "ts-test-key-00000000000000000000", // secret-scan-ok
    },
  };
  const otherProviders = [
    "anthropic",
    "openai",
    "google",
    "openrouter",
    "xai",
    "deepseek",
    "groq",
    "mistral",
    "together",
    "perplexity",
    "cohere",
    "fireworks",
  ];
  for (let i = 0; i < 19; i += 1) {
    const provider = otherProviders[i % otherProviders.length];
    profiles[`${provider}:acct-${i}`] = {
      type: "api_key",
      provider,
      key: `test-key-${provider}-${i}-0000000000`, // secret-scan-ok
    };
  }
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({ version: 1, profiles }, null, 2),
    "utf-8",
  );
  await fs.writeFile(path.join(dir, "1p.json"), JSON.stringify({}), "utf-8");
  return { dir, agentDir };
}

// Text only one fixture group's candidates carry, so a judge request names the
// group it was built for (the request's question keys are per part, not per group).
const GROUP_MARKERS = [
  "handles domain workflow",
  "performs runtime operation",
  "architectural notes",
  "earlier discussion",
] as const;

function groupOfRequest(bodyText: string): string {
  const found = GROUP_MARKERS.filter((marker) => bodyText.includes(marker));
  return found.length === 1 ? found[0] : `unknown(${found.length})`;
}

function build250kCandidates(): Candidate[] {
  const out: Candidate[] = [];
  for (let i = 0; i < 240; i += 1) {
    out.push(
      makeCandidate(
        "skill",
        `skill-${i.toString().padStart(3, "0")}`,
        `skill-${i}: handles domain workflow ${i} with structured guidance and checklists ` + "detail ".repeat(20),
        4_500,
      ),
    );
  }
  for (let i = 0; i < 180; i += 1) {
    out.push(
      makeCandidate(
        "tool",
        `tool_${i.toString().padStart(3, "0")}`,
        `tool_${i}: performs runtime operation ${i} on workspace or gateway resources ` + "param ".repeat(20),
      ),
    );
  }
  for (let i = 0; i < 32; i += 1) {
    out.push(
      makeCandidate(
        "memory",
        `mem/doc-${i}.md:1-40`,
        `doc-${i}.md: architectural notes and operational evidence for component ${i} ` + "context note ".repeat(90),
        3_200,
      ),
    );
  }
  for (let i = 0; i < 12; i += 1) {
    out.push(
      makeCandidate(
        "chat",
        `chat:main/sub/${i}`,
        `chat ${i}: earlier discussion about runtime performance and event loop blocks ` + "message ".repeat(80),
      ),
    );
  }
  return out;
}

describe("hydrated judge fan-out event-loop responsiveness", () => {
  it("fans out 250k+ token multi-group judging concurrently, prepares target once, yields between parts, and bounds per-slice CPU", async () => {
    const { dir, agentDir } = await setupMultiAccountStateDir();
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = dir;

    const realFetch = globalThis.fetch;
    let measurePhase = false;
    let fetchCalls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let expectedParts = 0;
    let turnId = 0;
    const fetchesPerTurn = new Map<number, number>();
    const fetchesPerGroupTurn = new Map<string, number>();
    let gateOpened = false;
    let releaseGate: (() => void) | null = null;
    let gatePromise: Promise<void> = Promise.resolve();
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      fetchCalls += 1;
      const bodyText = typeof init?.body === "string" ? init.body : "";
      const parsed = JSON.parse(bodyText) as { questions?: Record<string, unknown> };

      if (measurePhase) {
        inFlight += 1;
        if (inFlight > maxInFlight) {
          maxInFlight = inFlight;
        }
        fetchesPerTurn.set(turnId, (fetchesPerTurn.get(turnId) ?? 0) + 1);
        const groupTurn = `${groupOfRequest(bodyText)}@${turnId}`;
        fetchesPerGroupTurn.set(groupTurn, (fetchesPerGroupTurn.get(groupTurn) ?? 0) + 1);

        if (!gateOpened) {
          if (inFlight >= expectedParts) {
            gateOpened = true;
            if (fallbackTimer) {
              clearTimeout(fallbackTimer);
              fallbackTimer = null;
            }
            releaseGate?.();
          } else {
            if (!fallbackTimer) {
              fallbackTimer = setTimeout(() => {
                fallbackTimer = null;
                gateOpened = true;
                releaseGate?.();
              }, SERIAL_FALLBACK_MS);
            }
            await gatePromise;
          }
        }
        inFlight -= 1;
      }

      const answers: Record<string, unknown> = {};
      for (const qid of Object.keys(parsed.questions ?? {})) {
        answers[qid] = { type: "noul", noul: 0.42 };
      }
      return new Response(
        JSON.stringify({
          model: "jev-1.13.0",
          answers,
          usage: {
            input_tokens: Math.ceil(bodyText.length / 2.3), // secret-scan-ok: token counts
            output_tokens: Object.keys(answers).length * 20, // secret-scan-ok: token counts
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const candidates = build250kCandidates();
      const groups = groupCandidates(candidates);
      const nonEmptyGroups = [...groups.values()].filter((entries) => entries.length > 0).length;
      expect(nonEmptyGroups).toBe(4);

      const JEV: HelperChoice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
      const ctx = {
        agentId: "main",
        config: {} as PlayerOneConfig,
        agentDir,
      };
      const brief = "Investigating event-loop blocks over 1 s during hydrated context_search judge fan-out";

      // Warm module caches / JIT once and discover the deterministic part count.
      await judgeGroups(
        groups,
        brief,
        createHydratedJudge(ctx, { chooseRanker: () => JEV, noRankerReason: () => "none" }),
      );
      expectedParts = fetchCalls;
      expect(expectedParts).toBeGreaterThanOrEqual(8);

      fetchCalls = 0;
      inFlight = 0;
      maxInFlight = 0;
      turnId = 0;
      fetchesPerTurn.clear();
      fetchesPerGroupTurn.clear();
      gateOpened = false;
      gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      measurePhase = true;

      const authProfilesPath = path.join(agentDir, "auth-profiles.json");
      const statSpy = vi.spyOn(fsSync, "statSync");
      let measured: FanoutCooperationMeasurement<Awaited<ReturnType<typeof judgeGroups>>>;
      let authStoreStats = 0;
      try {
        measured = await measureFanoutCooperation(
          () =>
            judgeGroups(
              groups,
              brief,
              createHydratedJudge(ctx, { chooseRanker: () => JEV, noRankerReason: () => "none" }),
            ),
          () => {
            turnId += 1;
          },
        );
        authStoreStats = statSpy.mock.calls.filter((call) => String(call[0]) === authProfilesPath).length;
      } finally {
        statSpy.mockRestore();
      }

      const judgements = measured.result;
      const totalInTok = judgements.reduce((sum, j) => sum + (j.run.ok ? (j.run.inputTokens ?? 0) : 0), 0);
      const totalScored = judgements.reduce((sum, j) => sum + (j.run.ok ? j.run.scores.size : 0), 0);
      const maxFetchesInSingleTurn = Math.max(0, ...fetchesPerTurn.values());
      const maxGroupFetchesInSingleTurn = Math.max(0, ...fetchesPerGroupTurn.values());
      const requestGroups = new Set([...fetchesPerGroupTurn.keys()].map((key) => key.slice(0, key.lastIndexOf("@"))));
      const expectedMinYields = expectedParts - nonEmptyGroups;

      expect(fetchCalls).toBe(expectedParts);
      expect(totalInTok).toBeGreaterThanOrEqual(250_000);
      expect(totalScored).toBe(candidates.length);
      for (const judgement of judgements) {
        expect(judgement.run.ok).toBe(true);
        if (judgement.run.ok) {
          for (const score of judgement.run.scores.values()) {
            expect(score).toBe(0.42);
          }
        }
      }

      // 1. True concurrent fan-out across groups and parts (not serial).
      expect(maxInFlight, `maxInFlight=${maxInFlight} expectedParts=${expectedParts}`).toBe(expectedParts);
      // 2. Multi-part groups yield via setImmediate between part dispatches so
      //    per-part setup/serialization never coalesces into one synchronous turn.
      expect(
        measured.yields,
        `yields=${measured.yields} expectedMinYields=${expectedMinYields}`,
      ).toBeGreaterThanOrEqual(expectedMinYields);
      expect(
        maxFetchesInSingleTurn,
        `maxFetchesInSingleTurn=${maxFetchesInSingleTurn} nonEmptyGroups=${nonEmptyGroups}`,
      ).toBeLessThanOrEqual(nonEmptyGroups);
      //    Per group too: the bound above can't see one group sending all its
      //    parts in a single turn when that group has no more parts than there
      //    are groups (this fixture: 4/2/2/1 parts across 4 groups).
      expect([...requestGroups].toSorted()).toEqual([...GROUP_MARKERS].toSorted());
      expect(maxGroupFetchesInSingleTurn, `fetchesPerGroupTurn=${JSON.stringify([...fetchesPerGroupTurn])}`).toBe(1);
      // 3. Target and auth preparation run once per call, not once per part.
      expect(authStoreStats, `authStoreStats=${authStoreStats} fetchCalls=${fetchCalls}`).toBeGreaterThan(0);
      expect(authStoreStats, `authStoreStats=${authStoreStats} fetchCalls=${fetchCalls}`).toBeLessThan(fetchCalls);
      // 4. Backstops only: a generous thread-CPU cap per slice for a gross CPU
      //    spin, and a generous active ELU cap for non-CPU blocking holds.
      expect(measured.maxSliceCpuMs, `maxSliceCpuMs=${measured.maxSliceCpuMs.toFixed(1)}ms`).toBeLessThan(
        MAX_SLICE_CPU_MS,
      );
      expect(measured.maxSliceEluMs, `maxSliceEluMs=${measured.maxSliceEluMs.toFixed(1)}ms`).toBeLessThan(
        MAX_SLICE_ELU_BACKSTOP_MS,
      );
    } finally {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      globalThis.fetch = realFetch;
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
    }
  }, 30_000);
});
