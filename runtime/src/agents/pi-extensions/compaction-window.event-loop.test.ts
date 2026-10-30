/**
 * #776: the synchronous stretch of an automatic compaction, from Player One's exact
 * turn cut to the compactor's provider call, over a transcript shaped like the
 * one that crash-looped a tenant: an older section behind a previous
 * compaction, ~370 compacted messages, a retained suffix, all near a 1M
 * window. Everything in that stretch runs as one macrotask, so whatever it
 * costs is time the event loop, and `/health`, cannot answer.
 *
 * Measured with a timer probe (the largest gap between 5 ms interval ticks),
 * not by timing the call: the question is whether the loop could run, and a
 * timer that cannot fire is the direct observation of that.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { prepareCompaction } from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent/core/extensions/types";
import type { SessionEntry } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import { takeBusiestLoopHolderSinceLastRead } from "../../infra/loop-holders.js";
import { resolveCompactionPolicy } from "../compaction-policy.js";
import { collectCompactionBranchTurns, estimateCompactionBranchSuffixTokens } from "../compaction-turn-cut.js";
import { __testing as compactionTesting } from "../compaction.js";
import { setCompactionSafeguardRuntime } from "./compaction-safeguard-runtime.js";
import compactionSafeguardExtension from "./compaction-safeguard.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

const tempDirs: string[] = [];

afterEach(() => {
  compactionTesting.setRunPlayerOneCompactorCallForTest();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Complete turns (ask, a tool call carrying a file body, its result, a reply)
 * and then one long in-flight turn of tool loops, which the forced cut keeps
 * verbatim: the tenant's newest turn was such a loop, ~69k tokens of it.
 */
function buildBranch(params: { olderTurns: number; prefixTurns: number; inFlightLoops: number }): SessionEntry[] {
  const entries: SessionEntry[] = [];
  let parentId: string | null = null;
  let clock = Date.parse("2026-09-01T00:00:00Z");
  const push = (entry: Record<string, unknown>) => {
    const id = `e${entries.length.toString(16).padStart(8, "0")}`;
    clock += 1_000;
    entries.push({ ...entry, id, parentId, timestamp: new Date(clock).toISOString() } as SessionEntry);
    parentId = id;
    return id;
  };
  const ask = (n: number) =>
    push({
      type: "message",
      message: { role: "user", content: `Please continue step ${n}. ${"u".repeat(280)}`, timestamp: clock },
    });
  const toolLoop = (n: number) => {
    push({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: `plan ${n} `.repeat(30) },
          {
            type: "toolCall",
            id: `call-${n}`,
            name: "workspace_write_file",
            arguments: { path: `jobs/step-${n}.md`, content: "F".repeat(9_800) },
          },
        ],
        stopReason: "toolUse",
        provider: "anthropic",
        model: "claude-opus-5",
        timestamp: clock,
      },
    });
    push({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: `call-${n}`,
        toolName: "workspace_write_file",
        content: [{ type: "text", text: `wrote jobs/step-${n}.md ${"r".repeat(360)}` }],
        isError: false,
        timestamp: clock,
      },
    });
  };
  const turn = (n: number) => {
    const startId = ask(n);
    toolLoop(n);
    push({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `Step ${n} written.` }],
        stopReason: "stop",
        provider: "anthropic",
        model: "claude-opus-5",
        timestamp: clock,
      },
    });
    return startId;
  };
  for (let n = 0; n < params.olderTurns; n += 1) {
    turn(-1 - n);
  }
  const windowStartId = turn(0);
  push({ type: "compaction", summary: "previous checkpoint", firstKeptEntryId: windowStartId, tokensBefore: 900_000 });
  for (let n = 1; n < params.prefixTurns; n += 1) {
    turn(n);
  }
  ask(10_000);
  for (let n = 0; n < params.inFlightLoops; n += 1) {
    toolLoop(10_000 + n);
  }
  return entries;
}

/** Tool output an agent really produces: a progress line of dots with no port after it. */
function injectDottedRunsBeforeCut(branch: SessionEntry[], cutIndex: number, runChars: number): void {
  let injected = 0;
  for (let index = cutIndex - 1; index >= 0 && injected < 2; index -= 1) {
    const entry = branch[index] as { type: string; message?: { role?: string; content?: unknown } };
    if (entry.type === "message" && entry.message?.role === "toolResult") {
      entry.message.content = [{ type: "text", text: `waiting ${".".repeat(runChars)} ready` }];
      injected += 1;
    }
  }
}

const model = {
  id: "claude-opus-5",
  name: "Claude Opus 5",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://example.invalid",
  contextWindow: 1_000_000,
  maxTokens: 128_000,
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as unknown as Model<Api>;

/**
 * compact.ts's cut, pi's preparation, then the real safeguard and summariser up
 * to the provider call, which is stubbed: nothing here reaches a network.
 */
async function runCompactionWindow(params: { dottedRunChars: number; qualityGuardEnabled?: boolean }) {
  const branch = buildBranch({ olderTurns: 250, prefixTurns: 93, inFlightLoops: 25 });
  const turns = collectCompactionBranchTurns(branch);
  const policy = resolveCompactionPolicy({
    contextWindowTokens: 1_000_000,
    configuredReserveTokens: 20_000,
    configuredKeepRecentTokens: 60_000,
    immutablePromptTokens: 47_605,
    compactableTurns: turns,
    force: true,
  });
  if (!policy.ok) {
    throw new Error(`policy refused the fixture: ${policy.reason}`);
  }
  const firstRetained = turns[policy.cut.compactedTurns];
  if (!firstRetained) {
    throw new Error("the fixture retained no turn");
  }
  if (params.dottedRunChars > 0) {
    injectDottedRunsBeforeCut(branch, firstRetained.startEntryIndex, params.dottedRunChars);
  }
  const keepRecentTokens = estimateCompactionBranchSuffixTokens({
    entries: branch,
    firstKeptEntryIndex: firstRetained.startEntryIndex,
  });

  let handler: Handler | undefined;
  compactionSafeguardExtension({
    on: (event: string, next: Handler) => {
      if (event === "session_before_compact") {
        handler = next;
      }
    },
  } as unknown as ExtensionAPI);
  const sessionManager = {};
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-window-"));
  tempDirs.push(agentDir);
  setCompactionSafeguardRuntime(sessionManager, {
    model,
    contextWindowTokens: 1_000_000,
    activeOperationId: "op-776",
    forcedFirstKeptEntryId: firstRetained.startEntryId,
    agentDir,
    qualityGuardEnabled: params.qualityGuardEnabled ?? false,
  });
  let request: string | undefined;
  compactionTesting.setRunPlayerOneCompactorCallForTest(async ({ request: sent }) => {
    request = sent.userMessage;
    throw new Error("stop at the provider call");
  });

  takeBusiestLoopHolderSinceLastRead();
  let lastTick = performance.now();
  let maxGapMs = 0;
  const probe = setInterval(() => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - lastTick);
    lastTick = now;
  }, 5);
  try {
    const preparation = prepareCompaction(branch, { enabled: true, reserveTokens: 20_000, keepRecentTokens });
    await handler?.(
      { preparation, branchEntries: branch, customInstructions: "", signal: new AbortController().signal },
      {
        model: undefined,
        sessionManager,
        modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: {} }) },
      },
    );
  } finally {
    maxGapMs = Math.max(maxGapMs, performance.now() - lastTick);
    clearInterval(probe);
  }
  return { request, maxGapMs, holder: takeBusiestLoopHolderSinceLastRead(), keepRecentTokens };
}

// The longest the loop may stall while the window is prepared. Before the fix
// it was one ~7 s block, so the budget only has to tell that apart from a
// healthy run: 500 ms on the dev box, widened by the battery's per-lane scale
// on the NAS runners, where sibling jobs share the CPUs and a healthy run
// measured 609 ms and 1144 ms (battery runs 40387543532 and 40581617702).
const MAX_LOOP_GAP_MS = scaleTestTimeout(500);

describe("compaction window at the #776 shape", () => {
  it("does not hold the event loop when the compacted tail carries a long run of dots", async () => {
    const { request, maxGapMs } = await runCompactionWindow({ dottedRunChars: 2_000 });

    expect(request).toBeDefined();
    // Before the fix this stretch was one ~7 s block for two 2,000-char runs.
    expect(maxGapMs).toBeLessThan(MAX_LOOP_GAP_MS);
  }, 60_000);

  it("stays responsive with the quality guard on, which still extracts identifiers", async () => {
    const { request, maxGapMs } = await runCompactionWindow({ dottedRunChars: 2_000, qualityGuardEnabled: true });

    expect(request).toBeDefined();
    expect(maxGapMs).toBeLessThan(MAX_LOOP_GAP_MS);
  }, 60_000);

  it("names its synchronous preparation for the event-loop monitor", async () => {
    const { holder } = await runCompactionWindow({ dottedRunChars: 0 });

    expect(holder?.name).toMatch(/^compaction:/);
  }, 60_000);

  it("sends the whole compacted prefix and keeps the in-flight turn, as before", async () => {
    const { request, keepRecentTokens } = await runCompactionWindow({ dottedRunChars: 0 });

    // The tenant's keep was ~69k; the fixture's in-flight turn is the same order.
    expect(keepRecentTokens).toBeGreaterThan(50_000);
    expect(request).toContain("Please continue step 1.");
    expect(request).toContain("Please continue step 92.");
  }, 60_000);
});
