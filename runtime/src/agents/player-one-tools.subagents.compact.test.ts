import { afterEach, describe, expect, it, vi } from "vitest";
import "./player-one-tools.subagents.test-harness.js";
import {
  registerRunAgentCompaction,
  resetRunAgentCompactionHandlersForTests,
} from "./pi-embedded-runner/run/agent-compaction-seam.js";
import { createSubagentsTool } from "./tools/subagents-tool.js";

// `oc_subagents` action `compact`: an agent starts a compaction of its own
// session, and only its own (private-repo/1p/tasks/compaction-agent-triggered.md).

const CALLER = "agent:main:dashboard:writer";
const OTHER = "agent:main:dashboard:reviewer";

async function compact(agentSessionKey: string) {
  const tool = createSubagentsTool({ agentSessionKey, sandboxed: false, runId: "run-own" });
  const result = await tool.execute("call-1", { action: "compact" });
  return (result as { details: Record<string, unknown> }).details;
}

afterEach(() => {
  resetRunAgentCompactionHandlersForTests();
});

describe("oc_subagents action compact", () => {
  it("asks the calling session's own running turn, and no other session's", async () => {
    const own = vi.fn(() => ({ accepted: true as const }));
    const other = vi.fn(() => ({ accepted: true as const }));
    registerRunAgentCompaction([CALLER], own);
    registerRunAgentCompaction([OTHER], other);

    const details = await compact(CALLER);

    expect(own).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    expect(details).toMatchObject({ status: "ok", action: "compact", sessionKey: CALLER });
    expect(String(details.text)).toContain("before your next model call");
  });

  it("names why nothing was compacted when no turn of the session can take it", async () => {
    expect(await compact(CALLER)).toMatchObject({ status: "error", action: "compact", reason: "no_live_run" });

    registerRunAgentCompaction([CALLER], () => ({ accepted: false, reason: "unavailable" }));
    expect(await compact(CALLER)).toMatchObject({ status: "error", action: "compact", reason: "unavailable" });
  });

  it("a finished attempt's handler is gone, and a later attempt's is never removed by it", async () => {
    const earlier = registerRunAgentCompaction([CALLER], () => ({ accepted: true }));
    const later = vi.fn(() => ({ accepted: true as const }));
    registerRunAgentCompaction([CALLER], later);
    earlier();
    expect(await compact(CALLER)).toMatchObject({ status: "ok" });
    expect(later).toHaveBeenCalledOnce();
  });
});
