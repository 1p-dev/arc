import { afterEach, describe, expect, it, vi } from "vitest";
import { updateAuthProfileStoreWithLock } from "../../agents/auth-profiles/store.js";
import { recordMachineSignIn } from "../../agents/harnesses/machine-sign-in-account.js";
import { ANTIGRAVITY_HARNESS, CLAUDE_HARNESS } from "../../canon/harnesses/index.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import type { AcpRuntimeComputer } from "../runtime/types.js";
import { ArcHarnessRuntime } from "./runtime.js";
import type { AcpTransport } from "./transport.js";

/**
 * Antigravity CLI's limit through Arc's client: a sign-in whose account rests (its usage cooldown, the one store of
 * that rest) refuses the next start with the time it is back and says so in the session's status, and Arc starts no
 * process on the computer to read a quota (no `agy -p`). Another harness on the same agent and computer is never
 * refused by it.
 */

const NOW = Date.parse("2026-11-26T22:00:00Z");
const COMPUTER: AcpRuntimeComputer = { name: "Sam's server", nodeId: "node-1", reach: "computer" };
const ID = machineSignInProfileId(COMPUTER.nodeId, GOOGLE_ANTIGRAVITY_PROVIDER);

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

afterEach(async () => {
  await updateAuthProfileStoreWithLock({
    updater: (store) => {
      delete store.profiles[ID];
      delete store.usageStats?.[ID];
      return true;
    },
  });
});

describe("Antigravity CLI's limit in Arc's client", () => {
  it("a rest on the account refuses the next start, shows in the status, and starts nothing to read a quota", async () => {
    const { runtime, open } = runtimeWith();
    const handle = await ensure(runtime, "antigravity", "agent:agy:acp:1");
    expect((await runtime.getStatus({ handle })).details).not.toHaveProperty("restingUntil");

    const until = Date.now() + 60 * 60_000;
    await recordMachineSignIn({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: COMPUTER.nodeId,
      now: NOW,
      change: { kind: "resting", rest: { until, reason: "limit" } },
    });
    expect((await runtime.getStatus({ handle })).details).toMatchObject({
      restingUntil: new Date(until).toISOString(),
      restingReason: "limit",
    });
    await expect(ensure(runtime, "antigravity", "agent:agy:acp:2")).rejects.toThrow(
      `Antigravity CLI on Sam's server is at its Google limit until ${new Date(until).toISOString()}, as Accounts & Pools shows`,
    );
    // The words for a channel, on a start and on a turn, say the limit and its reset without the computer's name.
    const limitText = (notDone: string) =>
      `Antigravity CLI is at its Google limit until ${new Date(until).toISOString()}, as Accounts & Pools shows, so ${notDone}. It can run again after that time.`;
    await expect(ensure(runtime, "antigravity", "agent:agy:acp:2")).rejects.toMatchObject({
      limitText: limitText("its session was not started"),
      knownRefusal: true,
    });
    const events: unknown[] = [];
    for await (const event of runtime.runTurn({ handle, text: "hi", mode: "prompt", requestId: "r1" })) {
      events.push(event);
    }
    expect(events).toEqual([
      {
        type: "error",
        code: "ACP_TURN_FAILED",
        message: expect.stringContaining("Antigravity CLI on Sam's server is at its Google limit"),
        limitText: limitText("this turn was not sent"),
        knownRefusal: true,
        failoverReason: "rate_limit",
      },
    ]);
    // Another harness of the same agent on the same computer is not Antigravity's sign-in.
    await expect(ensure(runtime, "claude", "agent:agy:acp:3")).resolves.toBeDefined();
    expect(open).not.toHaveBeenCalled();
  });

  it("shows nothing for any other harness", async () => {
    const { runtime } = runtimeWith();
    const handle = await ensure(runtime, "claude", "agent:cc:acp:1");
    expect((await runtime.getStatus({ handle })).details).not.toHaveProperty("restingUntil");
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
