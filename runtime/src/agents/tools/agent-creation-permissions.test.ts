/**
 * Creating an agent gives it no more than its template does
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 9): admin rights
 * for a sandboxed agent, or a sandboxed template made without its sandbox, are
 * the operator's to give, through a permission request.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createFromSpec: vi.fn(async (_spec: { sandbox?: boolean }, _options?: unknown) => ({
    ok: true,
    agentId: "helpdesk",
    applied: {},
  })),
  template: { sandbox: true, title: "Help desk", body: "# Role", tools: [] } as Record<string, unknown>,
}));

vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveCreationProjectIds: () => ["project-1"],
}));
vi.mock("../forge/create-agent-from-spec.js", () => ({ createAgentFromSpec: mocks.createFromSpec }));
vi.mock("../../agents/template-registry.js", () => ({
  getTemplate: async () => mocks.template,
  loadPackFromDir: async () => mocks.template,
}));

const { createAgentForgeTool } = await import("./agent-forge-tool.js");
const { createAgentCreateTool } = await import("../registry/create.js");

function json(result: unknown): Record<string, unknown> {
  const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

describe("agent_forge", () => {
  beforeEach(() => mocks.createFromSpec.mockClear());

  it("keeps a sandboxed template sandboxed", async () => {
    const tool = createAgentForgeTool("agent:main:main", { refreshSkillIndex: async () => {} });

    const result = json(await tool.execute("call", { name: "Help desk", pack: "helpdesk", sandbox: false }));

    expect(result).toMatchObject({ created: false, error: "template_is_sandboxed" });
    expect(String(result.message)).toContain("operator");
    expect(mocks.createFromSpec).not.toHaveBeenCalled();
  });

  it("still makes a sandboxed template, and lets any template be made sandboxed", async () => {
    const tool = createAgentForgeTool("agent:main:main", { refreshSkillIndex: async () => {} });

    await tool.execute("call", { name: "Help desk", pack: "helpdesk" });
    mocks.template = { ...mocks.template, sandbox: false };
    await tool.execute("call", { name: "Help desk", pack: "helpdesk", sandbox: true });

    expect(mocks.createFromSpec).toHaveBeenCalledTimes(2);
    expect(mocks.createFromSpec.mock.calls.map((call) => call[0].sandbox)).toEqual([true, true]);
  });
});

describe("agent_create", () => {
  it("gives no admin rights: they are asked for, once the agent exists", async () => {
    const tool = createAgentCreateTool({ sessionKey: "agent:main:main" });

    const result = json(
      await tool.execute("call", { agentId: "ops", name: "Ops", domain: "ops", sandbox: true, admin: true }),
    );

    expect(result).toMatchObject({ error: "admin_needs_a_request" });
    expect(String(result.message)).toContain("permission_request");
  });
});
