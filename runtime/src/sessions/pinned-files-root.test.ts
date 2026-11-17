import { beforeEach, describe, expect, it, vi } from "vitest";

const sandboxMock = vi.hoisted(() => vi.fn());
const rootsMock = vi.hoisted(() => vi.fn());
vi.mock("../agents/sandbox/runtime-status.js", () => ({ resolveSandboxRuntimeStatus: sandboxMock }));
vi.mock("../media/local-roots.js", () => ({ resolveSessionMediaLocalRoots: rootsMock }));

const { resolvePinnedFilesRoot } = await import("./pinned-files-root.js");

const sessionKey = "agent:worker:subagent:abc";

beforeEach(() => {
  sandboxMock.mockReset();
  rootsMock.mockReset();
  sandboxMock.mockReturnValue({ sandboxed: false });
  rootsMock.mockReturnValue({ roots: ["/tmp", "/ws/project"], workspaceDir: "/ws/project" });
});

describe("resolvePinnedFilesRoot: pins resolve in the session's own workspace", () => {
  it("is the chat's workspace, asked with the entry's inherited workspace, never the media roots", () => {
    expect(resolvePinnedFilesRoot({ sessionKey, spawnedWorkspaceDir: "/ws/inherited" })).toEqual({
      ok: true,
      root: "/ws/project",
    });
    expect(rootsMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey, runtimeWorkspaceDir: "/ws/inherited" }),
    );
  });

  it("a sandboxed session has no root, and the host workspace is not even looked up", () => {
    sandboxMock.mockReturnValue({ sandboxed: true });
    expect(resolvePinnedFilesRoot({ sessionKey })).toEqual({ ok: false, reason: "sandboxed" });
    expect(rootsMock).not.toHaveBeenCalled();
  });

  it("a session with no workspace has no root", () => {
    rootsMock.mockReturnValue({ roots: ["/tmp"] });
    expect(resolvePinnedFilesRoot({ sessionKey })).toEqual({ ok: false, reason: "no-workspace" });
  });
});

// Skills run A2: the management chat's own workspace is not its project's, and a
// pin may be in either.
describe("resolvePinnedFilesRoot: a pin may be in the session's own workspace or its project's", () => {
  it("in a project chat, the project's workspace first and the agent's own after it", () => {
    rootsMock.mockReturnValue({
      roots: ["/tmp"],
      workspaceDir: "/ws/project",
      projectWorkspaceDir: "/ws/project",
      agentWorkspaceDir: "/ws/main",
    });
    expect(resolvePinnedFilesRoot({ sessionKey })).toEqual({ ok: true, root: "/ws/project", also: ["/ws/main"] });
  });

  it("a jailed agent's chat has no project workspace to pin from, as the media roots leave it out", () => {
    rootsMock.mockReturnValue({ roots: ["/tmp"], workspaceDir: "/ws/main", agentWorkspaceDir: "/ws/main" });
    expect(resolvePinnedFilesRoot({ sessionKey })).toEqual({ ok: true, root: "/ws/main" });
  });

  it("a chat in no project has the one workspace", () => {
    rootsMock.mockReturnValue({ roots: ["/tmp"], workspaceDir: "/ws/main", agentWorkspaceDir: "/ws/main" });
    expect(resolvePinnedFilesRoot({ sessionKey })).toEqual({ ok: true, root: "/ws/main" });
  });

  it("a sandboxed session has neither, and the host workspaces are not even looked up", () => {
    sandboxMock.mockReturnValue({ sandboxed: true });
    expect(resolvePinnedFilesRoot({ sessionKey })).toEqual({ ok: false, reason: "sandboxed" });
    expect(rootsMock).not.toHaveBeenCalled();
  });

  it("an agent with no local resources has neither, though its chat is filed in a project", () => {
    rootsMock.mockReturnValue({ roots: ["/tmp"] });
    expect(resolvePinnedFilesRoot({ sessionKey })).toEqual({ ok: false, reason: "no-workspace" });
  });
});
