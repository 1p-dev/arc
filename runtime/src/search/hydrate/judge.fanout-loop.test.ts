import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import type { HelperChoice } from "../../agents/routing/helper-model.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { Candidate } from "../context-search-candidates.js";
import { groupCandidates, judgeGroups } from "./groups.js";
import { createHydratedJudge } from "./judge.runtime.js";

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
  it("keeps worst event-loop block under 200 ms on a 250k+ token multi-group hydrated search", async () => {
    const { dir, agentDir } = await setupMultiAccountStateDir();
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = dir;

    const realFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      fetchCalls += 1;
      const bodyText = typeof init?.body === "string" ? init.body : "";
      const parsed = JSON.parse(bodyText) as { questions?: Record<string, unknown> };
      await new Promise((resolve) => setTimeout(resolve, 15));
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
      const JEV: HelperChoice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
      const ctx = {
        agentId: "main",
        config: {} as PlayerOneConfig,
        agentDir,
      };
      const brief = "Investigating event-loop blocks over 1 s during hydrated context_search judge fan-out";

      // Warm module caches / JIT once before measuring steady-state fan-out lag.
      await judgeGroups(
        groups,
        brief,
        createHydratedJudge(ctx, { chooseRanker: () => JEV, noRankerReason: () => "none" }),
      );

      fetchCalls = 0;
      const eld = monitorEventLoopDelay({ resolution: 1 });
      eld.enable();
      const timerLags: number[] = [];
      let lastTick = performance.now();
      const probe = setInterval(() => {
        const now = performance.now();
        timerLags.push(now - lastTick - 10);
        lastTick = now;
      }, 10);
      await new Promise((resolve) => setTimeout(resolve, 25));

      const judgements = await judgeGroups(
        groups,
        brief,
        createHydratedJudge(ctx, { chooseRanker: () => JEV, noRankerReason: () => "none" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      clearInterval(probe);
      eld.disable();

      const worstTimerLagMs = Math.max(0, ...timerLags);
      const eldMaxMs = eld.max / 1e6;
      const totalInTok = judgements.reduce((sum, j) => sum + (j.run.ok ? (j.run.inputTokens ?? 0) : 0), 0);
      const totalScored = judgements.reduce((sum, j) => sum + (j.run.ok ? j.run.scores.size : 0), 0);

      expect(fetchCalls).toBeGreaterThanOrEqual(8);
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
      expect(worstTimerLagMs, `worstTimerLagMs=${Math.round(worstTimerLagMs)}ms`).toBeLessThan(200);
      expect(eldMaxMs, `eldMaxMs=${Math.round(eldMaxMs)}ms`).toBeLessThan(200);
    } finally {
      globalThis.fetch = realFetch;
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
    }
  }, 30_000);
});
