import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A workspace in another project, reached by a trusted agent's own tool call, is confirmed rather than refused
 * (A-1126-37, Frank 26 Nov 2026). The access check and the token store are real; only the stores behind them are
 * doubled. These are the ways an agent, or another session, could try to get through without confirming, or carry a
 * confirm past the call it was given for.
 */

const fixture = vi.hoisted(() => ({
  workspaces: {} as Record<string, Record<string, unknown>>,
  owners: {} as Record<string, Array<{ id: string; name: string }>>,
  memoryWorkspaceIds: new Set<string>(),
  principal: "local" as "local" | "jailed" | "remote",
  delivered: [] as Array<{ sessionKey: string; text: string; data: Record<string, unknown>; type: string }>,
}));

vi.mock("./manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  workspaceGet: async (id: string) => fixture.workspaces[id],
  workspaceList: async () => Object.values(fixture.workspaces),
}));

vi.mock("../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSessionProjectId: () => "p-here",
  getProject: (id: string) =>
    ({ "p-here": { id: "p-here", name: "Default Project" }, "p-home": { id: "p-home", name: "Home" } })[id] ?? null,
  getGlobalLink: () => null,
  getProjectLink: () => null,
  listProjectsForEntity: (_type: string, id: string) => fixture.owners[id] ?? [],
  resolveEntityLinks: () => [],
}));

vi.mock("../projects/workspace-scope.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isStandaloneProjectWorkspaceId: () => true,
  projectWorkspaceOwnershipById: () =>
    new Map([...fixture.memoryWorkspaceIds].map((id) => [id, { memorySpaceIds: ["space-1"], standalone: true }])),
}));

vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAgentLocalResourcePrincipal: () => fixture.principal,
  agentHasLocalResourcePrincipal: () => true,
}));

vi.mock("../agents/confirm/record.runtime.js", () => ({
  deliverPassiveSystemEntry: async (entry: {
    sessionKey: string;
    text: string;
    data: Record<string, unknown>;
    type: string;
  }) => {
    fixture.delivered.push(entry);
  },
}));

const { requireWorkspaceAccess, requireWorkspaceFileAccess } = await import("./access.js");
const { withCallConfirm, confirmAnswerOf } = await import("./tools/call-confirm.js");
const { clearConfirmTokensForTest } = await import("../agents/confirm/tokens.js");
const { WorkspaceConfirmRequiredError } = await import("./cross-project-confirm.js");

const SESSION = "agent:coder:main";
const TRUSTED = { agentId: "coder", sessionKey: SESSION, sandboxed: false, runId: "run-1" } as const;
const WRITE = { workspaceId: "ws-home", path: "notes/today.md", content: "hello" };

/** One tool call's context, as the tool builds it from its params. */
const call = (
  params: Record<string, unknown>,
  base: Record<string, unknown> = TRUSTED,
  tool = "workspace_write_file",
) => withCallConfirm(base, tool, params);

/** The token a first call is answered with. */
async function tokenFor(
  params: Record<string, unknown>,
  base: Record<string, unknown> = TRUSTED,
  tool = "workspace_write_file",
) {
  const error = await requireWorkspaceAccess(params.workspaceId as string, call(params, base, tool), "manage").catch(
    (caught) => caught,
  );
  expect(error).toBeInstanceOf(WorkspaceConfirmRequiredError);
  return (error as InstanceType<typeof WorkspaceConfirmRequiredError>).token;
}

beforeEach(() => {
  fixture.workspaces = {
    "ws-home": { id: "ws-home", name: "Home Workspace", kind: "project", localPath: "/tmp/ws-home" },
    "ws-elsewhere": { id: "ws-elsewhere", name: "Elsewhere", kind: "project", localPath: "/tmp/ws-elsewhere" },
    "ws-wanda": { id: "ws-wanda", name: "Wanda", kind: "agent", agentId: "wanda", localPath: "/tmp/ws-wanda" },
    "ws-memory": { id: "ws-memory", name: "Memory home", kind: "project", localPath: "/tmp/ws-memory" },
  };
  fixture.owners = { "ws-home": [{ id: "p-home", name: "Home" }], "ws-elsewhere": [{ id: "p-home", name: "Home" }] };
  fixture.memoryWorkspaceIds = new Set(["ws-memory"]);
  fixture.principal = "local";
  fixture.delivered = [];
});

afterEach(() => {
  clearConfirmTokensForTest();
});

describe("a workspace in another project, reached by a trusted agent's tool call", () => {
  it("answers confirm_required naming the workspace, its project and this chat's, with a token and the exact re-send", async () => {
    const error = await requireWorkspaceAccess("ws-home", call(WRITE), "manage").catch((caught) => caught);
    expect(error).toBeInstanceOf(WorkspaceConfirmRequiredError);
    const answer = confirmAnswerOf(error);
    expect(answer?.details).toMatchObject({ status: "error", error: "confirm_required" });
    const message = String(answer?.details.message);
    expect(message).toContain("'Home Workspace' belongs to project Home; this chat is in project Default Project");
    expect(message).toContain(
      `send the same workspace_write_file call again with confirm: "${(error as { token: string }).token}" and reason:`,
    );
    expect(message).not.toContain("hello");
  });

  it("goes ahead when the same call comes back with the token and a reason, and records it in the log and the chat", async () => {
    const token = await tokenFor(WRITE);
    const granted = await requireWorkspaceAccess(
      "ws-home",
      call({ ...WRITE, confirm: token, reason: "filing\nthe notes‮ where Frank keeps them" }),
      "manage",
    );
    expect(granted.access).toMatchObject({ use: true, manage: true });
    await vi.waitFor(() => expect(fixture.delivered).toHaveLength(1));
    const [entry] = fixture.delivered;
    expect(entry).toMatchObject({ type: "agent-confirmed", sessionKey: SESSION });
    expect(entry.text).toContain("Reason: filing the notes where Frank keeps them");
    expect(entry.text).not.toContain("hello");
    expect(JSON.stringify(entry.data)).not.toContain("hello");
    expect(entry.data).toMatchObject({
      kind: "workspace:cross-project",
      tool: "workspace_write_file",
      workspaceId: "ws-home",
      projects: ["Home"],
    });
  });

  it("covers every check of the one call it confirmed (a path read twice, both sides of a move)", async () => {
    const token = await tokenFor(WRITE);
    const confirmed = call({ ...WRITE, confirm: token, reason: "both sides" });
    await requireWorkspaceAccess("ws-home", confirmed, "manage");
    await expect(requireWorkspaceAccess("ws-elsewhere", confirmed, "manage")).resolves.toMatchObject({
      workspace: { id: "ws-elsewhere" },
    });
  });

  it("is spent once: the same token again asks again", async () => {
    const token = await tokenFor(WRITE);
    await requireWorkspaceAccess("ws-home", call({ ...WRITE, confirm: token, reason: "first" }), "manage");
    const again = await requireWorkspaceAccess(
      "ws-home",
      call({ ...WRITE, confirm: token, reason: "second" }),
      "manage",
    ).catch((caught) => caught);
    expect(again).toBeInstanceOf(WorkspaceConfirmRequiredError);
    expect(again.refused).toEqual({ refusal: "unknown-or-used" });
    expect(again.message).toContain("already used");
  });

  it.each([
    ["another path", { ...WRITE, path: "notes/other.md" }, "workspace_write_file"],
    ["other content", { ...WRITE, content: "hello, changed" }, "workspace_write_file"],
    ["another workspace in the same project", { ...WRITE, workspaceId: "ws-elsewhere" }, "workspace_write_file"],
    ["another tool", WRITE, "workspace_delete_file"],
  ])("confirms nothing for %s", async (_what, other, tool) => {
    const token = await tokenFor(WRITE);
    const error = await requireWorkspaceAccess(
      other.workspaceId,
      call({ ...other, confirm: token, reason: "trying it on another call" }, TRUSTED, tool),
      "manage",
    ).catch((caught) => caught);
    expect(error).toBeInstanceOf(WorkspaceConfirmRequiredError);
    expect(error.refused?.refusal).toMatch(/other-part|facts-changed/);
  });

  it("confirms nothing from another session or another run", async () => {
    const token = await tokenFor(WRITE);
    const otherSession = await requireWorkspaceAccess(
      "ws-home",
      call({ ...WRITE, confirm: token, reason: "x" }, { ...TRUSTED, sessionKey: "agent:other:main" }),
      "manage",
    ).catch((caught) => caught);
    expect(otherSession.refused).toEqual({ refusal: "other-run" });
    const token2 = await tokenFor(WRITE);
    const otherRun = await requireWorkspaceAccess(
      "ws-home",
      call({ ...WRITE, confirm: token2, reason: "x" }, { ...TRUSTED, runId: "run-2" }),
      "manage",
    ).catch((caught) => caught);
    expect(otherRun.refused).toEqual({ refusal: "other-run" });
  });

  it("asks again when the workspace's projects changed since the token", async () => {
    const token = await tokenFor(WRITE);
    fixture.owners["ws-home"] = [
      { id: "p-home", name: "Home" },
      { id: "p-third", name: "Third" },
    ];
    const error = await requireWorkspaceAccess(
      "ws-home",
      call({ ...WRITE, confirm: token, reason: "x" }),
      "manage",
    ).catch((caught) => caught);
    expect(error.refused).toEqual({ refusal: "facts-changed" });
  });

  it("asks for a reason without spending the token", async () => {
    const token = await tokenFor(WRITE);
    for (const reason of [undefined, "", " \n\t‮ "]) {
      const error = await requireWorkspaceAccess("ws-home", call({ ...WRITE, confirm: token, reason }), "manage").catch(
        (caught) => caught,
      );
      expect(confirmAnswerOf(error)?.details).toMatchObject({ error: "confirm_reason_required" });
    }
    await expect(
      requireWorkspaceAccess("ws-home", call({ ...WRITE, confirm: token, reason: "now with a reason" }), "manage"),
    ).resolves.toBeDefined();
  });

  it("takes only a confirm token as one: a path repeated in delete's own confirm is no token", async () => {
    const params = { workspaceId: "ws-home", path: "old", recursive: true, confirm: "old" };
    const error = await requireWorkspaceFileAccess(
      "ws-home",
      undefined,
      "old",
      call(params, TRUSTED, "workspace_delete_file"),
      "manage",
    ).catch((caught) => caught);
    expect(error).toBeInstanceOf(WorkspaceConfirmRequiredError);
    expect(error.refused).toBeUndefined();
  });
});

describe("what a confirm never opens", () => {
  it("a sandboxed agent, or one with no sandbox flag at all, is refused outright and given no token", async () => {
    for (const base of [
      { ...TRUSTED, sandboxed: true },
      { agentId: "coder", sessionKey: SESSION },
    ]) {
      const error = await requireWorkspaceAccess("ws-home", call(WRITE, base), "manage").catch((caught) => caught);
      expect(error).not.toBeInstanceOf(WorkspaceConfirmRequiredError);
      expect(error.message).toMatch(/^workspace_in_another_project: /);
    }
  });

  it("a jailed or remote agent is refused outright", async () => {
    for (const principal of ["jailed", "remote"] as const) {
      fixture.principal = principal;
      const error = await requireWorkspaceAccess("ws-home", call(WRITE), "manage").catch((caught) => caught);
      expect(error).not.toBeInstanceOf(WorkspaceConfirmRequiredError);
    }
  });

  it("a sandboxed agent holding a token minted for a trusted one still gets nothing", async () => {
    const token = await tokenFor(WRITE);
    const error = await requireWorkspaceAccess(
      "ws-home",
      call({ ...WRITE, confirm: token, reason: "borrowed" }, { ...TRUSTED, sandboxed: true }),
      "manage",
    ).catch((caught) => caught);
    expect(error.message).toMatch(/^workspace_in_another_project: /);
  });

  it("another agent's private workspace and a workspace holding Memory Spaces keep their own refusals", async () => {
    const wanda = await requireWorkspaceAccess("ws-wanda", call({ ...WRITE, workspaceId: "ws-wanda" }), "manage").catch(
      (caught) => caught,
    );
    expect(wanda.message).toMatch(/^workspace_owned_by_another_agent: /);
    const memory = await requireWorkspaceAccess(
      "ws-memory",
      call({ ...WRITE, workspaceId: "ws-memory" }),
      "manage",
    ).catch((caught) => caught);
    expect(memory.message).toMatch(/^workspace_holds_memory_spaces: /);
  });

  it("a caller that passes no call (every other user of the access check) keeps the refusal", async () => {
    const error = await requireWorkspaceAccess("ws-home", TRUSTED, "manage").catch((caught) => caught);
    expect(error).not.toBeInstanceOf(WorkspaceConfirmRequiredError);
    expect(error.message).toMatch(/^workspace_in_another_project: /);
  });

  it("a caller with no session keeps the refusal", async () => {
    const { sessionKey: _sessionKey, ...noSession } = TRUSTED;
    const error = await requireWorkspaceAccess("ws-home", call(WRITE, noSession), "manage").catch((caught) => caught);
    expect(error.message).toMatch(/^workspace_in_another_project: /);
  });
});
