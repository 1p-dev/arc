import { beforeEach, describe, expect, it, vi } from "vitest";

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
 * The domain the forge asks `agent_create` for when a spec names none: the
 * one its chosen profile has of its own (the coding profile's), else the
 * forge's own default. Without the profile's, a forged coding agent was a
 * `general` one on its card and in the roster.
 */

async function domainAskedFor(spec: Record<string, unknown>): Promise<unknown> {
  await createAgentFromSpec(
    { id: "kit", name: "Kit", ...spec } as never,
    {
      logger: { info: vi.fn(), warn: vi.fn() },
      refreshSkillIndex: async () => ({ count: 0 }),
    } as never,
  );
  expect(execute).toHaveBeenCalledTimes(1);
  return execute.mock.calls[0][1].domain;
}

describe("the domain of a forged agent whose spec names none", () => {
  beforeEach(() => execute.mockClear());

  it("is coding for the coding profile", async () => {
    expect(await domainAskedFor({ profile: "coding" })).toBe("coding");
  });

  it("is the spec's own when it names one, whatever the profile", async () => {
    expect(await domainAskedFor({ profile: "coding", domain: "code" })).toBe("code");
  });

  it("is the forge's default for a profile with no domain of its own, and for none", async () => {
    expect(await domainAskedFor({ profile: "worker" })).toBe("general");
    execute.mockClear();
    expect(await domainAskedFor({})).toBe("general");
    execute.mockClear();
    expect(await domainAskedFor({ sandbox: true })).toBe("support");
  });
});
