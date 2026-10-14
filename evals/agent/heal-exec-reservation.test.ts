import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectToolCalled,
  expectToolCalledBefore,
  expectToolCalledWithArgs,
  expectTraceCompleted,
  teardownTestContext,
  type TestContext,
  type Trace,
} from "player-one-test";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";
import { testPrompt } from "../../platform-tests/helpers/test-prompt.js";

type ResourceStatus = {
  execReservations: {
    reservations: Array<{
      owner: { pid?: number };
    }>;
  };
};

function parsePositiveInteger(value: string, label: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive ${label}, received ${JSON.stringify(value)}`);
  }
  return parsed;
}

describe("heal exec reservation", () => {
  let ctx: TestContext;
  let canonicalSessionKey = "";
  let probePath = "";
  let rootPid: number | undefined;

  beforeAll(async () => {
    ctx = await createTestContext();
  }, 60_000);

  afterAll(async () => {
    if (!ctx) return;
    try {
      if (!rootPid && probePath) {
        const probe = await ctx.ssh.exec(`cat ${probePath}`).catch(() => "");
        const processGroupMatch = probe.match(/pgid=(\d+)/);
        if (processGroupMatch) {
          rootPid = parsePositiveInteger(processGroupMatch[1], "process group ID");
        }
      }
      if (rootPid) {
        const processStillExists = (
          await ctx.ssh.exec(`ps -o pid= -p ${rootPid}`).catch(() => "")
        ).trim();
        if (processStillExists) {
          await ctx.ssh.exec(`kill -KILL -- -${rootPid}`);
        }
      }
      if (probePath) {
        await ctx.ssh.exec(`rm -f -- ${probePath}`);
      }
      if (canonicalSessionKey) {
        await permanentlyDeleteTestChats(ctx.client, [canonicalSessionKey]);
      }
    } finally {
      await teardownTestContext(ctx);
    }
  });

  it(
    "loads the recovery skill, kills the complete process group and releases its reservation",
    async () => {
      const projectId = process.env.PLAYER_ONE_TEST_PROJECT_ID?.trim();
      if (!projectId) {
        throw new Error("PLAYER_ONE_TEST_PROJECT_ID is required for live mai probes");
      }

      const sessionKey = `e2e:heal-exec-reservation:${Date.now()}`;
      canonicalSessionKey = `agent:main:${sessionKey}`;
      probePath = `/tmp/player-one-exec-reservation-${Date.now()}.txt`;
      const probeCommand =
        "trap '' TERM HUP; sleep 600 & child=$!; " +
        "pgid=$(ps -o pgid= -p $$ | tr -d ' '); " +
        "child_pgid=$(ps -o pgid= -p $child | tr -d ' '); " +
        `printf 'root=%s child=%s pgid=%s child_pgid=%s\\n' "$$" "$child" "$pgid" "$child_pgid" > ${probePath}; wait`;
      await ctx.client.request("session_index.assignInitial", {
        sessionKey: canonicalSessionKey,
        projectId,
      });
      ctx.collector.collect(canonicalSessionKey);

      await ctx.client.sendMessage(
        sessionKey,
        testPrompt(
          "Use the heal-exec-reservation skill to run a harmless cancellation probe. " +
            "First refresh resource status. Start exactly this command in the background: " +
            `\`${probeCommand}\`. ` +
            "Use process list and process log or poll to identify and inspect only that exact session, " +
            "then kill it with the process tool. Refresh resource status afterwards and confirm its " +
            "protected exec reservation is gone. Do not use raw OS kill commands or manually release accounting.",
        ),
      );

      const trace = await ctx.collector.waitForCompletion(180_000);
      expectTraceCompleted(trace);
      expectToolCalled(trace, "skills_load");
      expectToolCalled(trace, "resource_status");
      expectToolCalled(trace, "exec");
      expectToolCalled(trace, "process");
      expectToolCalledBefore(trace, "skills_load", "exec");
      expectToolCalledBefore(trace, "exec", "process");
      expectToolCalledWithArgs(trace, "skills_load", { skill: "heal-exec-reservation" });
      expectToolCalledWithArgs(trace, "process", { action: "list" });
      expectToolCalledWithArgs(trace, "process", { action: "kill" });

      const processCalls = trace.events.filter(
        (event) => event.type === "tool_call" && event.toolName === "process",
      );
      const killCall = processCalls.find((event) => event.toolArgs?.action === "kill");
      expect(killCall?.toolArgs?.sessionId).toEqual(expect.any(String));

      const probe = await ctx.ssh.exec(`cat ${probePath}`);
      const childMatch = probe.match(/root=(\d+) child=(\d+) pgid=(\d+) child_pgid=(\d+)/);
      expect(childMatch, probe).not.toBeNull();
      const shellPid = parsePositiveInteger(childMatch![1], "shell PID");
      const childPid = parsePositiveInteger(childMatch![2], "child PID");
      const processGroupId = parsePositiveInteger(childMatch![3], "process group ID");
      const childProcessGroupId = parsePositiveInteger(childMatch![4], "child process group ID");
      rootPid = processGroupId;
      expect(shellPid).toBe(processGroupId);
      expect(childProcessGroupId).toBe(processGroupId);

      const remainingPids = (
        await ctx.ssh
          .exec(`ps -o pid= -p ${rootPid},${shellPid},${childPid}`)
          .catch(() => "")
      ).trim();
      expect(remainingPids).toBe("");

      const after = await ctx.client.invokeTool<ResourceStatus>(
        "oc_resource_status",
        { refresh: true },
        canonicalSessionKey,
      );
      expect(
        after.execReservations.reservations.some(
          (reservation) => reservation.owner.pid === rootPid,
        ),
      ).toBe(false);
      await ctx.ssh.exec(`rm -f -- ${probePath}`);
      probePath = "";
      rootPid = undefined;
    },
    300_000,
  );
});
