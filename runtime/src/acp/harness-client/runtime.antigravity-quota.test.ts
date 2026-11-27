import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_HARNESS, CLAUDE_HARNESS } from "../../canon/harnesses/index.js";
import type { AcpRuntimeComputer } from "../runtime/types.js";
import { recordAgyQuota, setAntigravityResting } from "./antigravity/quota-store.js";
import { parseAgyUsage, resetAntigravityRestingForTests } from "./antigravity/quota.js";
import { ArcHarnessRuntime } from "./runtime.js";
import type { AcpTransport } from "./transport.js";

/**
 * Antigravity CLI's quota through Arc's client: the sign-in's last stored read is shown in the session's status with
 * when it was read, a sign-in at rest refuses the next start with the reset time, and Arc starts no process on the
 * computer to read it (no `agy -p`). Another harness on the same agent and computer is never refused by it.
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

function runtimeWith(account = vi.fn(async () => undefined), failWith = "no process is started in this test") {
  const open = vi.fn(async (_launch: unknown) => {
    throw new Error(failWith);
  });
  const transport: AcpTransport = { open };
  const runtime = new ArcHarnessRuntime({
    definitionOf: (agent) => ({ antigravity: ANTIGRAVITY_HARNESS, claude: CLAUDE_HARNESS })[agent ?? ""],
    computer: {
      transport: () => transport,
      facts: () => ({ connected: true, platform: "linux", displayName: COMPUTER.name, relay: true }),
      publicEndpoints: () => undefined,
    },
    ownSignIn: { now: () => NOW, write: account },
  });
  return { runtime, open };
}

const ensure = (runtime: ArcHarnessRuntime, agent: string, sessionKey: string) =>
  runtime.ensureSession({ sessionKey, agent, mode: "persistent", computer: COMPUTER });

afterEach(() => {
  resetAntigravityRestingForTests();
});

describe("Antigravity CLI's quota in Arc's client", () => {
  it("shows the last stored read with its time, starts nothing to read it, and a rest refuses the next start", async () => {
    const quota = parseAgyUsage(OUT, NOW - 60 * 60_000);
    if (!quota) {
      throw new Error("the test's answer did not parse");
    }
    recordAgyQuota({ agentId: "agy", nodeId: COMPUTER.nodeId, quota });
    const { runtime, open } = runtimeWith();
    const handle = await ensure(runtime, "antigravity", "agent:agy:acp:1");
    expect((await runtime.getStatus({ handle })).details).toMatchObject({
      quota: "Gemini Models: weekly 0% left, resets 2026-12-03T21:17:23.000Z",
      quotaReadAt: new Date(NOW - 60 * 60_000).toISOString(),
    });
    expect(open).not.toHaveBeenCalled();

    setAntigravityResting({
      agentId: "agy",
      nodeId: COMPUTER.nodeId,
      resting: { until: Date.parse("2026-12-03T21:17:23Z"), reason: "limit" },
    });
    await expect(ensure(runtime, "antigravity", "agent:agy:acp:2")).rejects.toThrow(
      "Antigravity CLI on Sam's server is at its Google limit until 2026-12-03T21:17:23.000Z",
    );
    // Another harness of the same agent on the same computer is not Antigravity's sign-in.
    await expect(ensure(runtime, "claude", "agent:agy:acp:3")).resolves.toBeDefined();
    expect(open).not.toHaveBeenCalled();
  });

  it("shows nothing for any other harness", async () => {
    const { runtime } = runtimeWith();
    const handle = await ensure(runtime, "claude", "agent:cc:acp:1");
    expect((await runtime.getStatus({ handle })).details).not.toHaveProperty("quota");
  });

  it("an open refused on the sign-in marks the computer's account expired, and nothing else runs there", async () => {
    const account = vi.fn(async () => undefined);
    const { runtime, open } = runtimeWith(account, "Antigravity CLI initialize failed: Authentication required");
    const handle = await ensure(runtime, "antigravity", "agent:agy:acp:1");
    const events: unknown[] = [];
    await expect(
      (async () => {
        for await (const event of runtime.runTurn({ handle, text: "hi", mode: "prompt", requestId: "r1" } as never)) {
          events.push(event);
        }
      })(),
    ).rejects.toThrow();
    await vi.waitFor(() =>
      expect(account).toHaveBeenCalledWith({
        nodeId: "node-1",
        computerName: "Sam's server",
        now: NOW,
        change: { kind: "failed", status: "expired" },
      }),
    );
    // The only process asked for is the session's own adapter: never agy's headless mode, never a /usage read.
    for (const [launch] of open.mock.calls) {
      expect(JSON.stringify(launch)).not.toMatch(/"-p"|\/usage/u);
    }
  });

  it("never tells an account for any other harness", async () => {
    const account = vi.fn(async () => undefined);
    const { runtime } = runtimeWith(account, "Authentication required");
    const handle = await ensure(runtime, "claude", "agent:cc:acp:1");
    await expect(
      (async () => {
        for await (const _event of runtime.runTurn({ handle, text: "hi", mode: "prompt", requestId: "r1" } as never)) {
          // drain
        }
      })(),
    ).rejects.toThrow();
    expect(account).not.toHaveBeenCalled();
  });
});
