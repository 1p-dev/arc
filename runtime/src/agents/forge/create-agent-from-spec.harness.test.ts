import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { type HarnessCreator, planHarnessCreation } from "../agent-harness/creation.js";
import { scopeOf } from "../agent-harness/scope.js";

const execute = vi.hoisted(() =>
  vi.fn(async (_callId: string, _params: Record<string, unknown>) => ({
    // The forge stops here: what it asked agent_create for is what is under test.
    content: [{ type: "text", text: JSON.stringify({ created: false }) }],
  })),
);

vi.mock("../registry/create.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createAgentCreateTool: () => ({ execute }),
}));

import { createAgentFromSpec } from "./create-agent-from-spec.js";

/**
 * A harness agent an agent forges starts able to change its folder, writes
 * allowed, as every harness agent does unless its creator chooses otherwise
 * (Frank's ruling, 21 Nov 2026): the forge hands `agent_create` the spec's
 * harness block as given, and the block's default is folder.
 */

describe("a forged harness agent", () => {
  it("starts with its folder and writes allowed, and reads as mayChange folder", async () => {
    await createAgentFromSpec(
      { id: "kit", name: "Kit", harness: "claude" } as never,
      {
        logger: { info: vi.fn(), warn: vi.fn() },
        refreshSkillIndex: async () => ({ count: 0 }),
      } as never,
    );
    expect(execute).toHaveBeenCalledTimes(1);
    const harness = execute.mock.calls[0][1].harness;
    expect(harness).toBe("claude");

    const creator: HarnessCreator = { kind: "agent", sessionKey: "agent:main:main", runId: "run-1" };
    const planned = await planHarnessCreation({ harness }, creator, {
      isTurnFromInside: () => true,
      mayStartHarness: async () => true,
      isSessionSandboxed: () => false,
      config: () => ({}) as PlayerOneConfig,
      readMachine: () => undefined,
      // Claude Code brings a model of its own, so no account's model is needed to make it.
      arcDefaultModel: async () => ({ own: true }),
    });
    expect(planned).toMatchObject({ ok: true, plan: { row: { reach: "folder", readOnly: false, machine: null } } });
    expect(planned.ok && scopeOf(planned.plan.row)).toBe("folder");
  });
});
