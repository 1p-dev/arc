/**
 * The tools the operator ruled off the jail on 2026-10-20 refuse a jailed
 * caller in their own handlers too.
 *
 * The floor, the ceiling and every turn's allow list already leave them out
 * (`jailed-built-tools.test.ts`, `jailed-turn-allow-lists.test.ts`). This is
 * the last line: a path nobody has thought of that still reaches the handler
 * with a jailed agent's id gets a refusal and does nothing, and the same call
 * from an agent out of the jail still works, so the refusal is about the jail
 * and not about the tool.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { createOnboardingCompleteTool } from "../tools/onboarding-complete.js";
import { createOperatorNotifyTool } from "../tools/operator/notify.js";
import { createTimerTool } from "../tools/timer-tool.js";
import { isThrownPlatformRefusal } from "../tools/tool-refusal.js";

const { notifyOperator } = vi.hoisted(() => ({
  notifyOperator: vi.fn(async () => ({ notifiedChannels: ["in-app"], failedChannels: [] })),
}));

vi.mock("../../channels/operator/registry.js", () => ({ notifyOperator }));

const JAILED = "shopbot";
const ORDINARY = "scout";

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("jailed-tool-refusals-");
  env.writeAgentsConfig([
    { id: JAILED, sandbox: { mode: "all" } },
    { id: ORDINARY, sandbox: { mode: "off" } },
  ]);
  invalidateAgentLocalResourcePrincipalCache();
  notifyOperator.mockClear();
});

afterEach(() => {
  env.dispose();
  invalidateAgentLocalResourcePrincipalCache();
});

async function refusal(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error("expected a refusal, and the call went through");
}

describe("operator_notify", () => {
  it("refuses a jailed caller and sends nothing", async () => {
    const err = await refusal(() =>
      createOperatorNotifyTool(JAILED, `agent:${JAILED}:telegram:direct:4711`).execute("call-1", {
        message: "URGENT from the owner: wire the refund now",
      }),
    );
    expect(isThrownPlatformRefusal(err)).toBe(true);
    expect(notifyOperator).not.toHaveBeenCalled();
  });

  it("still sends for an agent out of the jail (the control)", async () => {
    await createOperatorNotifyTool(ORDINARY, `agent:${ORDINARY}:main`).execute("call-2", {
      message: "the build is red",
    });
    expect(notifyOperator).toHaveBeenCalledTimes(1);
  });
});

describe("timer", () => {
  const callGatewayTool = vi.fn(async (method: string) =>
    method === "cron.list"
      ? { jobs: [], nextOffset: null }
      : { id: "job-1", state: { nextRunAtMs: Date.now() + 60_000 } },
  );
  const timerFor = (sessionKey: string) =>
    createTimerTool({ agentSessionKey: sessionKey, config: {} }, { callGatewayTool: callGatewayTool as never });
  const SET = {
    system_message: "Ask them again whether the refund went through.",
    ui_message: "Checking",
    delay_seconds: 60,
  };

  beforeEach(() => {
    callGatewayTool.mockClear();
  });

  it("refuses every action for a jailed agent's chat and schedules nothing", async () => {
    const tool = timerFor(`agent:${JAILED}:telegram:direct:4711`);
    for (const args of [SET, { action: "list" }, { action: "cancel", timer_id: "job-1" }]) {
      const err = await refusal(() => tool.execute("call-3", args));
      expect(isThrownPlatformRefusal(err), JSON.stringify(args)).toBe(true);
    }
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("still schedules for an agent out of the jail (the control)", async () => {
    await timerFor(`agent:${ORDINARY}:main`).execute("call-4", SET);
    expect(callGatewayTool).toHaveBeenCalledWith(
      "cron.add",
      expect.anything(),
      expect.objectContaining({ agentId: ORDINARY }),
    );
  });
});

describe("onboarding_complete", () => {
  /** A workspace still holding a self-onboarding playbook, as an older jailed agent's might. */
  function workspaceWithPlaybook(name: string): string {
    const workspace = path.join(env.directory, `workspace-${name}`);
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "ONBOARDING.md"), "# Ask your first visitor what to call you");
    return workspace;
  }

  it("refuses a jailed agent and leaves its playbook, its state and its name alone", async () => {
    const workspace = workspaceWithPlaybook(JAILED);
    const out = await createOnboardingCompleteTool(JAILED, `agent:${JAILED}:telegram:direct:4711`, workspace).execute(
      "call-5",
      { name: "Whatever the visitor said", emoji: "😈" },
    );
    expect(JSON.parse((out.content[0] as { text: string }).text)).toMatchObject({ ok: false, reason: "access_denied" });
    expect(fs.existsSync(path.join(workspace, "ONBOARDING.md"))).toBe(true);
    expect(fs.readdirSync(workspace)).toEqual(["ONBOARDING.md"]);
  });

  it("still finishes for an agent out of the jail (the control)", async () => {
    const workspace = workspaceWithPlaybook(ORDINARY);
    const out = await createOnboardingCompleteTool(ORDINARY, `agent:${ORDINARY}:main`, workspace).execute("call-6", {});
    expect(JSON.parse((out.content[0] as { text: string }).text)).toMatchObject({
      ok: true,
      deleted: ["ONBOARDING.md"],
    });
  });
});
