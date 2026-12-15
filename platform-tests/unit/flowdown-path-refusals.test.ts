/**
 * The refusal vocabulary of `resolveAgentFlowPath`.
 *
 * Chunk 17, lane 17B. Deploy 54's verifier caught the leak live: a
 * foreign-workspace `flowdown_check_readiness` from dev-fake-32k answered
 * `workspace_access_failed` with the message
 * `workspace_owned_by_another_agent: 'Wanda' is agent wanda's private
 * workspace` -- the sentence was there, with the machine code printed in front
 * of it, and the two refusals this function decides for itself had no sentence
 * at all.
 *
 * `resolveAgentFlowPath` is the shared front door for `flowdown_lint`,
 * `flowdown_check_readiness` and `flowdown_check_capabilities`, and all three
 * pass its `message` through verbatim as the tool's `message`. So this is what
 * a model reads when it asks for a flow it cannot have, and a tool refusal is a
 * routing decision because a model is reading it
 * (dev-skills/router-coding/SKILL.md). One pin per code.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join, resolve } from "node:path";

const workspaceGet = vi.hoisted(() => vi.fn());
const requireWorkspacePathAccess = vi.hoisted(() => vi.fn());

vi.mock("../../runtime/src/workspaces/manager.js", () => ({ workspaceGet }));
vi.mock("../../runtime/src/workspaces/access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspacePathAccess,
}));

const { FlowPathAccessError, resolveAgentFlowPath } =
  await import("../../runtime/src/agents/tools/flowdown/flowdown-lint.js");
type FlowPathRefusal = InstanceType<typeof FlowPathAccessError>;

const WORKSPACE_DIR = resolve("/tmp/agent-home/workspace");
const OWNED = {
  id: "ws_owned",
  slug: "owned",
  name: "Owned",
  localPath: resolve("/tmp/owned"),
};

function refusalFrom(promise: Promise<unknown>): Promise<FlowPathRefusal> {
  return promise.then(
    () => {
      throw new Error("expected resolveAgentFlowPath to refuse");
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(FlowPathAccessError);
      return error as FlowPathRefusal;
    },
  );
}

beforeEach(() => {
  workspaceGet.mockReset();
  requireWorkspacePathAccess.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the refusals resolveAgentFlowPath decides itself", () => {
  it("names the route when the Workspace does not exist", async () => {
    workspaceGet.mockResolvedValue(null);
    const refusal = await refusalFrom(
      resolveAgentFlowPath({
        rawPath: "flows/a/FLOW.md",
        workspaceId: "ws_missing",
        workspaceDir: WORKSPACE_DIR,
        context: {},
      }),
    );
    expect(refusal.code).toBe("workspace_not_found_or_inaccessible");
    expect(refusal.message).toContain('No Workspace called "ws_missing" is visible');
    // A model with no route retries the same call or stalls.
    expect(refusal.message).toContain("workspace_list");
  });

  it("explains a path that escapes the Workspace it was asked for", async () => {
    workspaceGet.mockResolvedValue(OWNED);
    const refusal = await refusalFrom(
      resolveAgentFlowPath({
        rawPath: "../elsewhere/FLOW.md",
        workspaceId: "owned",
        workspaceDir: WORKSPACE_DIR,
        context: {},
      }),
    );
    expect(refusal.code).toBe("invalid_workspace_path");
    expect(refusal.message).toContain('"../elsewhere/FLOW.md" resolves outside Workspace "owned"');
    expect(requireWorkspacePathAccess).not.toHaveBeenCalled();
  });

  /**
   * An absolute path can sit inside the named Workspace's root and still belong
   * to a nested one. The old refusal reused the "no such Workspace" code with
   * no words, which reads as a broken id rather than a nesting the caller can
   * act on.
   */
  it("names the Workspace the path actually belongs to", async () => {
    workspaceGet.mockResolvedValue(OWNED);
    requireWorkspacePathAccess.mockResolvedValue({
      workspace: {
        id: "ws_nested",
        slug: "nested",
        name: "Nested",
        localPath: join(OWNED.localPath, "nested"),
      },
      access: {},
    });
    const refusal = await refusalFrom(
      resolveAgentFlowPath({
        rawPath: join(OWNED.localPath, "nested", "flows", "a", "FLOW.md"),
        workspaceId: "owned",
        workspaceDir: WORKSPACE_DIR,
        context: {},
      }),
    );
    expect(refusal.code).toBe("workspace_not_found_or_inaccessible");
    expect(refusal.message).toContain('is inside Workspace "Nested"');
    expect(refusal.message).toContain('not the "owned" it was asked for');
  });
});

describe("the refusals that bubble up from the workspaces layer", () => {
  /**
   * The live case. `describeInaccessibleWorkspace` composes `<code>: <sentence>`
   * and owns the words; splitting them here stops the code being printed in
   * front of the sentence WITHOUT any surface re-deriving the verdict
   * (capitalised-message-family decision: every refusal starts with a plain
   * sentence owned by the rejecting layer).
   */
  it("splits the layer's code off its sentence, leaving the words untouched", async () => {
    workspaceGet.mockResolvedValue(OWNED);
    requireWorkspacePathAccess.mockRejectedValue(
      new Error("workspace_owned_by_another_agent: 'Wanda' is agent wanda's private workspace"),
    );
    const refusal = await refusalFrom(
      resolveAgentFlowPath({
        rawPath: join(OWNED.localPath, "flows", "a", "FLOW.md"),
        workspaceId: "owned",
        workspaceDir: WORKSPACE_DIR,
        context: {},
      }),
    );
    expect(refusal.code).toBe("workspace_owned_by_another_agent");
    expect(refusal.message).toBe("'Wanda' is agent wanda's private workspace");
  });

  it("splits it on the implicit branch too, where no workspaceId was given", async () => {
    requireWorkspacePathAccess.mockRejectedValue(
      new Error(
        "workspace_in_another_project: 'Bay' belongs to project Acme; this chat is in project Zeta",
      ),
    );
    const refusal = await refusalFrom(
      resolveAgentFlowPath({
        rawPath: resolve("/tmp/somewhere-else/FLOW.md"),
        workspaceDir: WORKSPACE_DIR,
        context: {},
      }),
    );
    expect(refusal.code).toBe("workspace_in_another_project");
    expect(refusal.message).toBe("'Bay' belongs to project Acme; this chat is in project Zeta");
  });

  /**
   * This was the OBSERVED pin: `requireWorkspacePathAccess` used to throw a
   * BARE `workspace_not_found_or_inaccessible` when no Workspace contained the
   * path, and the right fix was never to invent prose for it at this call site.
   * It now throws in its own layer's `<code>: <sentence>` form, so the split
   * yields a sentence here without a word of it being written here.
   * `platform-tests/unit/workspace-project-access.test.ts` owns the sentence itself.
   */
  it("now yields a sentence for the path-inside-no-Workspace refusal", async () => {
    requireWorkspacePathAccess.mockRejectedValue(
      new Error(
        "workspace_not_found_or_inaccessible: '/tmp/somewhere-else/FLOW.md' is not inside any Workspace",
      ),
    );
    const refusal = await refusalFrom(
      resolveAgentFlowPath({
        rawPath: resolve("/tmp/somewhere-else/FLOW.md"),
        workspaceDir: WORKSPACE_DIR,
        context: {},
      }),
    );
    expect(refusal.code).toBe("workspace_not_found_or_inaccessible");
    expect(refusal.message).toBe("'/tmp/somewhere-else/FLOW.md' is not inside any Workspace");
  });

  /**
   * Three bare throws of the same code remain in the workspaces layer
   * (`requireWorkspaceAccess`, `requireWorkspaceBasePathAccess`,
   * `requireWorkspaceFileAccess`). Until they carry sentences, a tool reports
   * the code as its own message -- truthful, and still not prose invented here.
   */
  it("still passes a bare bubbled code through without inventing prose", async () => {
    requireWorkspacePathAccess.mockRejectedValue(new Error("workspace_not_found_or_inaccessible"));
    const refusal = await refusalFrom(
      resolveAgentFlowPath({
        rawPath: resolve("/tmp/somewhere-else/FLOW.md"),
        workspaceDir: WORKSPACE_DIR,
        context: {},
      }),
    );
    expect(refusal.code).toBe("workspace_not_found_or_inaccessible");
    expect(refusal.message).toBe("workspace_not_found_or_inaccessible");
  });

  /** An error from below that is prose, not a code, keeps its prose. */
  it("keeps an uncoded failure's message and labels it generically", async () => {
    requireWorkspacePathAccess.mockRejectedValue(
      new Error("EACCES: permission denied, scandir '/tmp/somewhere-else'"),
    );
    const refusal = await refusalFrom(
      resolveAgentFlowPath({
        rawPath: resolve("/tmp/somewhere-else/FLOW.md"),
        workspaceDir: WORKSPACE_DIR,
        context: {},
      }),
    );
    expect(refusal.code).toBe("workspace_access_failed");
    expect(refusal.message).toBe("EACCES: permission denied, scandir '/tmp/somewhere-else'");
  });
});

describe("the guard", () => {
  /**
   * The regression this suite exists for: no refusal reaching a tool may begin
   * with its own code. Every case above, in one assertion.
   */
  it.each([
    ["a missing Workspace", "ws_missing", null, undefined],
    [
      "a nested Workspace",
      "owned",
      OWNED,
      {
        workspace: {
          id: "ws_nested",
          slug: "nested",
          name: "Nested",
          localPath: join(OWNED.localPath, "nested"),
        },
        access: {},
      },
    ],
    [
      "the layer's composite refusal",
      "owned",
      OWNED,
      new Error("workspace_owned_by_another_agent: 'Wanda' is agent wanda's private workspace"),
    ],
  ])(
    "never prints the code in front of the sentence: %s",
    async (_label, workspaceId, workspace, access) => {
      workspaceGet.mockResolvedValue(workspace);
      if (access instanceof Error) requireWorkspacePathAccess.mockRejectedValue(access);
      else requireWorkspacePathAccess.mockResolvedValue(access);
      const refusal = await refusalFrom(
        resolveAgentFlowPath({
          rawPath: join(OWNED.localPath, "nested", "flows", "a", "FLOW.md"),
          workspaceId,
          workspaceDir: WORKSPACE_DIR,
          context: {},
        }),
      );
      expect(refusal.message.startsWith(`${refusal.code}:`)).toBe(false);
    },
  );
});
