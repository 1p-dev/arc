import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_HARNESS, CLAUDE_HARNESS } from "../../canon/harnesses/index.js";
import type { AcpRuntimeComputer } from "../runtime/types.js";
import { resetAntigravityRestingForTests } from "./antigravity-quota.js";
import { ArcHarnessRuntime } from "./runtime.js";
import type { AcpTransport } from "./transport.js";

/**
 * Antigravity CLI's quota read through Arc's client: read when its session starts on its computer, shown in the
 * session's status, and a sign-in at its Google limit refuses the next start with the reset time. Another harness on
 * the same agent and computer never reads it and is never refused by it.
 */

const NOW = Date.parse("2026-11-26T22:00:00Z");
const COMPUTER: AcpRuntimeComputer = { name: "Sam's server", nodeId: "node-1", reach: "computer" };
const OUT = JSON.stringify({
  status: "SUCCESS",
  command: {
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Hydrogen",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-03T21:17:23Z" },
          ],
        },
      ],
    },
  },
});

function runtimeWith(run: ReturnType<typeof vi.fn>) {
  const transport: AcpTransport = {
    open: async () => {
      throw new Error("no process is started in this test");
    },
  };
  return new ArcHarnessRuntime({
    definitionOf: (agent) => ({ antigravity: ANTIGRAVITY_HARNESS, claude: CLAUDE_HARNESS })[agent ?? ""],
    computer: {
      transport: () => transport,
      facts: () => ({ connected: true, platform: "linux", displayName: COMPUTER.name, relay: true }),
      publicEndpoints: () => undefined,
    },
    agyQuota: { run: run as never, now: () => NOW },
  });
}

const ensure = (runtime: ArcHarnessRuntime, agent: string, sessionKey: string) =>
  runtime.ensureSession({ sessionKey, agent, mode: "persistent", computer: COMPUTER });

afterEach(() => {
  resetAntigravityRestingForTests();
});

describe("Antigravity CLI's quota in Arc's client", () => {
  it("is read at its start, shown in its status, and rests the sign-in until the bucket resets", async () => {
    const run = vi.fn(async () => ({ code: 0, answer: OUT }));
    const runtime = runtimeWith(run);
    const handle = await ensure(runtime, "antigravity", "agent:agy:acp:1");
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () =>
      expect((await runtime.getStatus({ handle })).details).toMatchObject({
        quota: "Gemini Models: weekly 0% left, resets 2026-12-03T21:17:23.000Z",
        restingUntil: "2026-12-03T21:17:23.000Z",
      }),
    );
    await expect(ensure(runtime, "antigravity", "agent:agy:acp:2")).rejects.toThrow(
      "Antigravity CLI on Sam's server is at its Google limit until 2026-12-03T21:17:23.000Z",
    );
    // Another harness of the same agent on the same computer is not Antigravity's sign-in.
    await expect(ensure(runtime, "claude", "agent:agy:acp:3")).resolves.toBeDefined();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("never reads for any other harness", async () => {
    const run = vi.fn(async () => ({ code: 0, answer: OUT }));
    const runtime = runtimeWith(run);
    const handle = await ensure(runtime, "claude", "agent:cc:acp:1");
    expect(run).not.toHaveBeenCalled();
    expect((await runtime.getStatus({ handle })).details).not.toHaveProperty("quota");
  });
});
