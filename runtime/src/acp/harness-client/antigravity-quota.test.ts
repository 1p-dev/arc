import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGY_QUOTA_AFTER_FAILURE_GAP_MS,
  AGY_QUOTA_MAX_BYTES,
  AGY_QUOTA_READ_EVERY_MS,
  AgyQuotaWatch,
  agyRestingFrom,
  antigravityResting,
  antigravityRestingRefusal,
  isAgyLimitFailure,
  parseAgyUsage,
  resetAntigravityRestingForTests,
  runAgyUsage,
} from "./antigravity-quota.js";
import { COMPUTER_CLI_SHELL, resetComputerCliForTests } from "./computer-cli.js";
import type { AcpLaunch, AcpTransport } from "./transport.js";

/**
 * Antigravity CLI's quota, read from `agy -p /usage --output-format json` on its computer, and the resting state it
 * puts that agent's sign-in on that computer in.
 */

const NOW = Date.parse("2026-11-26T22:00:00Z");
const GEMINI_RESET = "2026-12-03T21:17:23Z";
const FIVE_H_RESET = "2026-11-27T01:00:00Z";

function answer(gemini: number, claude5h = 1, claudeReset = "1970-01-01T00:00:00Z"): string {
  return JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: gemini,
                reset_time: GEMINI_RESET,
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              { id: "3p-5h", window: "5h", remaining_fraction: claude5h, reset_time: claudeReset },
            ],
          },
        ],
      },
    },
    usage: { inputTokens: 0, outputTokens: 0 },
  });
}

afterEach(() => {
  resetAntigravityRestingForTests();
});

describe("parsing agy's /usage answer", () => {
  it("reads groups, models and buckets, and takes a 1970 reset as none", () => {
    const quota = parseAgyUsage(answer(0.9938), NOW);
    expect(quota?.readAt).toBe(NOW);
    expect(quota?.groups).toEqual([
      {
        name: "Gemini Models",
        models: ["Gemini 4 Hydrogen", "Gemini 3.8 Flash"],
        buckets: [
          { id: "gemini-weekly", window: "weekly", remainingFraction: 0.9938, resetsAt: Date.parse(GEMINI_RESET) },
        ],
      },
      {
        name: "Claude and GPT models",
        models: [],
        buckets: [
          { id: "3p-weekly", window: "weekly", remainingFraction: 1 },
          { id: "3p-5h", window: "5h", remainingFraction: 1 },
        ],
      },
    ]);
  });

  it.each([
    ["empty", ""],
    ["not JSON", "Error: not signed in"],
    ["a failed command", JSON.stringify({ status: "ERROR", command: { data: { groups: [] } } })],
    ["no groups", JSON.stringify({ status: "SUCCESS", command: { data: {} } })],
    [
      "groups with junk buckets",
      JSON.stringify({
        status: "SUCCESS",
        command: { data: { groups: [{ buckets: [{ id: 1 }, "x", { id: "b" }] }, 7] } },
      }),
    ],
    ["an array", "[1,2]"],
    ["oversized", `{"status":"SUCCESS","pad":"${"x".repeat(AGY_QUOTA_MAX_BYTES)}"}`],
  ])("is none for %s", (_what, text) => {
    expect(parseAgyUsage(text, NOW)).toBeUndefined();
  });

  it("clamps a fraction outside 0..1 and ignores unknown fields", () => {
    const text = JSON.stringify({
      status: "SUCCESS",
      extra: { anything: true },
      command: { data: { groups: [{ name: "G", buckets: [{ id: "b", remaining_fraction: -2, odd: 1 }] }] } },
    });
    expect(parseAgyUsage(text, NOW)?.groups[0]?.buckets).toEqual([{ id: "b", remainingFraction: 0 }]);
  });
});

describe("resting at a limit", () => {
  const quotaAt = (gemini: number, claude5h = 1, claudeReset?: string) => {
    const quota = parseAgyUsage(answer(gemini, claude5h, claudeReset), NOW);
    if (!quota) {
      throw new Error("fixture did not parse");
    }
    return quota;
  };

  it("rests until the reset of the empty bucket of the session's model's group", () => {
    expect(agyRestingFrom({ quota: quotaAt(0), model: "gemini-4-hydrogen", now: NOW })).toEqual({
      until: Date.parse(GEMINI_RESET),
      reason: "weekly-limit",
    });
    // Near empty counts too.
    expect(agyRestingFrom({ quota: quotaAt(0.004), model: "gemini-3.8-flash", now: NOW })?.until).toBe(
      Date.parse(GEMINI_RESET),
    );
  });

  it("does not rest a model whose own group has room", () => {
    expect(agyRestingFrom({ quota: quotaAt(0), model: "claude-sonnet-4-6", now: NOW })).toBeUndefined();
    expect(agyRestingFrom({ quota: quotaAt(0.5), model: "gemini-4-hydrogen", now: NOW })).toBeUndefined();
  });

  it("with no model known, rests only when every group is out", () => {
    expect(agyRestingFrom({ quota: quotaAt(0), now: NOW })).toBeUndefined();
    expect(agyRestingFrom({ quota: quotaAt(0, 0, FIVE_H_RESET), now: NOW })).toEqual({
      until: Date.parse(GEMINI_RESET),
      reason: "weekly-limit",
    });
  });

  it("never rests on an empty bucket that names no reset (1970), nor on one already past", () => {
    expect(agyRestingFrom({ quota: quotaAt(1, 0), model: "claude-opus", now: NOW })).toBeUndefined();
    expect(
      agyRestingFrom({ quota: quotaAt(0), model: "gemini-4-hydrogen", now: Date.parse(GEMINI_RESET) + 1 }),
    ).toBeUndefined();
  });

  it("after a turn failed on a Google limit, rests until the soonest reset of a used bucket", () => {
    expect(
      agyRestingFrom({ quota: quotaAt(0.4, 0.3, FIVE_H_RESET), model: "claude-x", limitHit: true, now: NOW }),
    ).toEqual({ until: Date.parse(FIVE_H_RESET), reason: "5h-limit" });
    // Nothing used that resets: nothing to say when, so no rest.
    expect(agyRestingFrom({ quota: quotaAt(1), model: "claude-x", limitHit: true, now: NOW })).toBeUndefined();
  });

  it("is kept by computer, holds for every agent there, refuses with the reset time, and ends at it", async () => {
    const watch = new AgyQuotaWatch(
      { sessionKey: "agent:agy:acp:1", agentId: "agy", nodeId: "node-1" },
      { run: async () => ({ code: 0, answer: answer(0) }), now: () => NOW, model: () => "gemini-4-hydrogen" },
    );
    await watch.readIfDue();
    const computer = { name: "studio-mac", nodeId: "node-1" };
    expect(antigravityRestingRefusal({ agentId: "agy", computer, now: NOW, refused: "start" })).toBe(
      "Antigravity CLI on studio-mac is at its Google limit until 2026-12-03T21:17:23.000Z (weekly-limit), so its session was not started. It can run again after that time.",
    );
    // agy keeps one sign-in per computer: another agent there shares it, and rests with it.
    expect(antigravityRestingRefusal({ agentId: "other", computer, now: NOW, refused: "start" })).toContain(
      "at its Google limit",
    );
    // The same agent on another computer is another sign-in.
    expect(
      antigravityRestingRefusal({
        agentId: "agy",
        computer: { name: "x", nodeId: "node-2" },
        now: NOW,
        refused: "turn",
      }),
    ).toBeUndefined();
    expect(antigravityResting({ agentId: "agy", nodeId: "node-1", now: Date.parse(GEMINI_RESET) })).toBeUndefined();
  });

  it("knows a limit failure by its record, never by its words", () => {
    expect(isAgyLimitFailure({ rpcCode: 429 })).toBe(true);
    expect(isAgyLimitFailure({ rpcCode: -32603, rpcData: { status: "RESOURCE_EXHAUSTED" } })).toBe(true);
    expect(isAgyLimitFailure({ rpcCode: -32603, rpcData: { error: { code: 429 } } })).toBe(true);
    expect(isAgyLimitFailure(new Error("RESOURCE_EXHAUSTED: quota"))).toBe(false);
    expect(isAgyLimitFailure({ rpcCode: -32603, rpcData: { message: "quota exceeded" } })).toBe(false);
    expect(isAgyLimitFailure(undefined)).toBe(false);
  });
});

describe("a session's reads", () => {
  function watchWith(answers: Array<{ code: number | null; answer: string } | Error>) {
    let now = NOW;
    const run = vi.fn(async () => {
      const next = answers.shift() ?? { code: 0, answer: answer(1) };
      if (next instanceof Error) {
        throw next;
      }
      return next;
    });
    const watch = new AgyQuotaWatch(
      { sessionKey: "agent:agy:acp:1", agentId: "agy", nodeId: "node-1" },
      { run, now: () => now, model: () => "gemini-4-hydrogen" },
    );
    return {
      watch,
      run,
      advance: (ms: number) => (now += ms),
      resting: () => antigravityResting({ agentId: "agy", nodeId: "node-1", now }),
    };
  }

  it("reads at the start, then at most every 15 minutes", async () => {
    const { watch, run, advance } = watchWith([]);
    await watch.readIfDue();
    expect(watch.readIfDue()).toBeUndefined();
    advance(AGY_QUOTA_READ_EVERY_MS - 1);
    expect(watch.readIfDue()).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    advance(1);
    await watch.readIfDue();
    expect(run).toHaveBeenCalledTimes(2);
    expect(watch.latest?.groups).toHaveLength(2);
  });

  it("reads after a failed turn, at most once a minute, and a limit failure rests on the latest read", async () => {
    const { watch, run, advance, resting } = watchWith([
      { code: 0, answer: answer(0.5) },
      { code: 0, answer: answer(0.5) },
    ]);
    await watch.readIfDue();
    advance(AGY_QUOTA_AFTER_FAILURE_GAP_MS - 1);
    expect(watch.afterFailure(true)).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    // The gemini bucket is half used and resets: the failure on a limit rests the sign-in until then.
    expect(resting()?.until).toBe(Date.parse(GEMINI_RESET));
    advance(1);
    await watch.afterFailure(false);
    expect(run).toHaveBeenCalledTimes(2);
    // A read that finds room, with no limit failure since, lets it run again.
    expect(resting()).toBeUndefined();
  });

  it("a failed or junk read changes nothing and never throws", async () => {
    const { watch, run, advance, resting } = watchWith([
      { code: 0, answer: answer(0) },
      new Error("not connected"),
      { code: 0, answer: "junk" },
      { code: 1, answer: answer(1) },
    ]);
    await watch.readIfDue();
    expect(resting()?.until).toBe(Date.parse(GEMINI_RESET));
    for (let i = 0; i < 3; i += 1) {
      advance(AGY_QUOTA_READ_EVERY_MS);
      await expect(watch.readIfDue()).resolves.toBeUndefined();
    }
    expect(run).toHaveBeenCalledTimes(4);
    expect(resting()?.until).toBe(Date.parse(GEMINI_RESET));
  });
});

describe("the read on the computer", () => {
  const SAMS = { nodeId: "node-1", name: "sams-server" };
  afterEach(() => {
    resetComputerCliForTests();
  });

  function transport(stdout: string, code = 0): { transport: AcpTransport; launches: AcpLaunch[] } {
    const launches: AcpLaunch[] = [];
    return {
      launches,
      transport: {
        open: async (launch) => {
          launches.push(launch);
          // The look for agy on the computer (`computer-cli.ts`) finds it where Google's installer puts it.
          const said = launch.command === COMPUTER_CLI_SHELL ? "/home/sam/.local/bin/agy" : stdout;
          return {
            stdin: new WritableStream<Uint8Array>(),
            stdout: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(said));
                controller.close();
              },
            }),
            stop: async () => {},
            exited: Promise.resolve(code),
          };
        },
      },
    };
  }

  it("runs exactly `agy -p /usage --output-format json` by agy's path found there, no shell, nothing added to its environment", async () => {
    const fake = transport(answer(1));
    const result = await runAgyUsage({
      transport: fake.transport,
      computer: SAMS,
      cwd: "/home/sam/.player-one/agents/agy",
    });
    expect(fake.launches.slice(1)).toEqual([
      {
        command: "/home/sam/.local/bin/agy",
        args: ["-p", "/usage", "--output-format", "json"],
        env: {},
        cwd: "/home/sam/.player-one/agents/agy",
      },
    ]);
    expect(result.code).toBe(0);
    expect(parseAgyUsage(result.answer, NOW)).toBeDefined();
  });

  it("refuses an answer longer than its bound", async () => {
    const fake = transport("x".repeat(AGY_QUOTA_MAX_BYTES + 1));
    await expect(runAgyUsage({ transport: fake.transport, computer: SAMS })).rejects.toThrow(
      /more than it was asked for/u,
    );
    expect(fake.launches[1]?.cwd).toBe("/");
  });
});
