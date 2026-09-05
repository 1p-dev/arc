/**
 * The media tools accept the path `image_generate` hands back.
 *
 * v0.3.193 shakedown, N7: `oc_image` refused the absolute path from
 * `image_generate`'s own `Saved:` line (`local_media_path_not_allowed`, "Local
 * image path is outside the authorized media roots"), while the `workspace://`
 * form of the same file worked. One tool wrote where the other would not read.
 *
 * The mechanism is a workspace disagreement, the same family as
 * `engram/inbox/2026-08-23-a-default-that-is-not-the-sessions-project.md`. A
 * session that belongs to a project works in that PROJECT'S workspace, and
 * `resolveGeneratedMediaDestination` -- the one resolver `image_generate` stages
 * through -- honours that. The media tools built their accepted roots from the
 * tool's `workspaceDir`, which is the AGENT workspace, plus the default local
 * roots; a project workspace lives under the config home and is in neither
 * list. Under a workspace-only fs policy, as a researcher-role agent has, the
 * accepted roots are the agent workspace alone.
 *
 * So acceptance now derives from the same resolver the writer stages through,
 * and these pin the round trip rather than the wording.
 */
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const projectWorkspaceMock = vi.fn();

vi.mock("../session-project-workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-project-workspace.js")>()),
  resolveSessionProjectWorkspace: (...args: unknown[]) => projectWorkspaceMock(...args),
}));

const { resolveGeneratedMediaDestination } = await import("../../sessions/generated-media-destination.js");
const { resolveMediaToolLocalRoots } = await import("./media-tool-shared.js");

const AGENT_WORKSPACE = path.join(path.sep, "srv", "state", "workspaces", "agent-main");
const PROJECT_WORKSPACE = path.join(path.sep, "srv", "config", "workspaces", "testing-workspace");
const SESSION_KEY = "agent:researcher:dashboard:abc";

function isInsideOneOf(roots: readonly string[], candidate: string): boolean {
  return roots.some((root) => {
    const rel = path.relative(root, candidate);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

describe("media tool roots vs the generated-media destination", () => {
  beforeEach(() => {
    projectWorkspaceMock.mockReset().mockReturnValue(null);
  });

  it("accepts the directory image_generate stages into when the session belongs to a project", () => {
    projectWorkspaceMock.mockReturnValue({
      workspaceDir: PROJECT_WORKSPACE,
      workspaceId: "ws-testing",
      workspaceName: "Testing Workspace",
    });

    // Where the writer puts the file, from the resolver it actually calls.
    const destination = resolveGeneratedMediaDestination({
      sessionKey: SESSION_KEY,
      agentId: "researcher",
      runtimeWorkspaceDir: AGENT_WORKSPACE,
    });
    expect(destination?.dir).toBe(path.join(PROJECT_WORKSPACE, "media", "generated"));

    // What the reader will accept, under the tightest policy an agent can have.
    const roots = resolveMediaToolLocalRoots(AGENT_WORKSPACE, {
      workspaceOnly: true,
      sessionKey: SESSION_KEY,
      agentId: "researcher",
    });

    expect(isInsideOneOf(roots, path.join(destination!.dir, "kestrel.png"))).toBe(true);
  });

  it("keeps the agent workspace as well -- the extra root is added, not swapped", () => {
    projectWorkspaceMock.mockReturnValue({
      workspaceDir: PROJECT_WORKSPACE,
      workspaceId: "ws-testing",
      workspaceName: "Testing Workspace",
    });

    const roots = resolveMediaToolLocalRoots(AGENT_WORKSPACE, {
      workspaceOnly: true,
      sessionKey: SESSION_KEY,
      agentId: "researcher",
    });

    expect(roots).toContain(AGENT_WORKSPACE);
    expect(roots).toContain(PROJECT_WORKSPACE);
  });

  it("adds nothing for a session with no project -- the control", () => {
    // resolveSessionProjectWorkspace returns null for the default project and
    // for a session with no project at all, and the writer then stages into the
    // agent workspace. The reader must not gain a root in that case, or the pin
    // above would pass for the wrong reason.
    const roots = resolveMediaToolLocalRoots(AGENT_WORKSPACE, {
      workspaceOnly: true,
      sessionKey: SESSION_KEY,
      agentId: "researcher",
    });

    expect(roots).toEqual([AGENT_WORKSPACE]);
  });

  it("adds nothing when no session is named", () => {
    // The tool descriptions are built at tool-creation time and some callers
    // have no session. No session, no project workspace, no widening.
    projectWorkspaceMock.mockReturnValue({
      workspaceDir: PROJECT_WORKSPACE,
      workspaceId: "ws-testing",
      workspaceName: "Testing Workspace",
    });

    const roots = resolveMediaToolLocalRoots(AGENT_WORKSPACE, { workspaceOnly: true });

    expect(roots).toEqual([AGENT_WORKSPACE]);
    expect(projectWorkspaceMock).not.toHaveBeenCalled();
  });

  it("keeps a sandboxed run to its copy", () => {
    // A sandboxed run works in a copy of the workspace, and `image_generate`
    // deliberately does NOT stage into the real one there. Acceptance follows
    // the writer: no project root is added, so the two still agree.
    projectWorkspaceMock.mockReturnValue({
      workspaceDir: PROJECT_WORKSPACE,
      workspaceId: "ws-testing",
      workspaceName: "Testing Workspace",
    });

    const roots = resolveMediaToolLocalRoots(AGENT_WORKSPACE, {
      workspaceOnly: true,
      sessionKey: SESSION_KEY,
      agentId: "researcher",
      sandboxed: true,
    });

    expect(roots).toEqual([AGENT_WORKSPACE]);
  });
});
