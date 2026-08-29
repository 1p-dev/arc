import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `agent_create` files the new agent in the calling chat's Project, and there
 * is no parameter to place it elsewhere (#629).
 *
 * The test stops at the resolver on purpose. Everything `agent_create` does
 * after resolving the Project -- config writes, workspace bootstrap, skill
 * installs -- is covered elsewhere and is expensive; what matters here is the
 * single question it asks, so the resolver records its arguments and then
 * throws, and the tool's own `project_not_found` path returns cleanly without
 * touching the disk.
 *
 * Red on the old code: it passed `projectId: params.project_id` straight
 * through, so a caller naming another Project reached the resolver with it.
 */

type ResolveArgs = { projectId?: unknown; sessionKey?: string; projectIds?: string[] };

const mocks = vi.hoisted(() => ({
  resolveCreationProjectIds: vi.fn((_params: { projectId?: unknown; sessionKey?: string; projectIds?: string[] }): string[] => {
    throw new Error("resolver reached");
  }),
}));

vi.mock("../../easyclaw/src/projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/projects/store.js")>()),
  resolveCreationProjectIds: mocks.resolveCreationProjectIds,
}));

import { createAgentCreateTool } from "../../easyclaw/src/agents/registry/create.js";

const SESSION_KEY = "agent:main:aa:creating-chat";

function payload(result: { content: Array<{ type: string; text?: string }> }) {
  return JSON.parse(String(result.content.find((item) => item.type === "text")?.text));
}

describe("agent_create Project inheritance", () => {
  beforeEach(() => {
    mocks.resolveCreationProjectIds.mockClear();
  });

  it("asks only for the calling session's Project", async () => {
    const result = await createAgentCreateTool({ sessionKey: SESSION_KEY }).execute("create", {
      agentId: "analyst",
      name: "Analyst",
      domain: "research",
    });

    expect(payload(result)).toMatchObject({ error: "project_not_found" });
    expect(mocks.resolveCreationProjectIds).toHaveBeenCalledWith({
      sessionKey: SESSION_KEY,
      projectIds: undefined,
    });
  });

  it("does not forward a project_id from the arguments", async () => {
    await createAgentCreateTool({ sessionKey: SESSION_KEY }).execute("create", {
      agentId: "analyst",
      name: "Analyst",
      domain: "research",
      project_id: "Somewhere Else",
    });

    // A stray `project_id` is not refused -- these schemas allow unknown
    // properties, so a model that still emits one gets no error -- but it must
    // never reach the resolver.
    const [args] = mocks.resolveCreationProjectIds.mock.calls[0] as [ResolveArgs];
    expect(args).not.toHaveProperty("projectId", "Somewhere Else");
    expect(mocks.resolveCreationProjectIds).toHaveBeenCalledWith({
      sessionKey: SESSION_KEY,
      projectIds: undefined,
    });
  });
});
