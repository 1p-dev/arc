import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireWorkspaceFileAccess: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/session-transcript", () => ({
  createEasySessionTranscriptHeader: vi.fn(),
  CURRENT_EASY_SESSION_VERSION: 1,
}));

vi.mock("openclaw/plugin-sdk/config-runtime", () => ({
  SessionStore: { mutate: vi.fn() },
}));

vi.mock("openclaw/plugin-sdk/agent-runtime", () => ({
  resolveAgentDir: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/media-understanding-runtime", () => ({
  transcribeAudioFileWithProvider: vi.fn(),
}));

vi.mock("../../plugin/src/openclaw-paths.js", () => ({
  getStateDir: vi.fn(),
}));
vi.mock("../../plugin/src/tools/debug-utils.js", () => ({
  loadSessionMeta: vi.fn(),
  parseAgentIdFromKey: vi.fn(),
  resolveSessionFile: vi.fn(),
}));

vi.mock("../../plugin/src/tools/workspace-manager.js", () => ({
  workspaceGet: vi.fn(),
}));

vi.mock("../../plugin/src/workspace-access.js", () => ({
  requireWorkspaceFileAccess: mocks.requireWorkspaceFileAccess,
}));

import { requireChatAttachmentRefsAccess } from "../../plugin/src/chat-attachments.js";

describe("chat attachment reference authority", () => {
  beforeEach(() => {
    mocks.requireWorkspaceFileAccess.mockReset();
    mocks.requireWorkspaceFileAccess.mockResolvedValue({});
  });

  it("checks every forwarded reference against the target agent and session", async () => {
    const refs = [
      {
        workspaceId: "agent-workspace-main",
        path: "attachments/audio/interview.m4a",
        fileName: "interview.m4a",
        mimeType: "audio/mp4",
        size: 140_000_000,
      },
      {
        workspaceId: "agent-workspace-main",
        path: "attachments/images/notes.png",
        fileName: "notes.png",
        mimeType: "image/png",
        size: 2_048,
      },
    ];

    await requireChatAttachmentRefsAccess(refs, {
      agentId: "main",
      sessionKey: "agent:main:aa:audio-chat",
    });

    expect(mocks.requireWorkspaceFileAccess).toHaveBeenCalledTimes(2);
    expect(mocks.requireWorkspaceFileAccess).toHaveBeenNthCalledWith(
      1,
      "agent-workspace-main",
      undefined,
      "attachments/audio/interview.m4a",
      { agentId: "main", sessionKey: "agent:main:aa:audio-chat" },
      "use",
    );
    expect(mocks.requireWorkspaceFileAccess).toHaveBeenNthCalledWith(
      2,
      "agent-workspace-main",
      undefined,
      "attachments/images/notes.png",
      { agentId: "main", sessionKey: "agent:main:aa:audio-chat" },
      "use",
    );
  });

  it("propagates an authority rejection", async () => {
    mocks.requireWorkspaceFileAccess.mockRejectedValueOnce(
      new Error("workspace_not_found_or_inaccessible"),
    );

    await expect(
      requireChatAttachmentRefsAccess(
        [
          {
            workspaceId: "another-agent-workspace",
            path: "attachments/audio/private.m4a",
            fileName: "private.m4a",
            mimeType: "audio/mp4",
            size: 1_024,
          },
        ],
        { agentId: "main", sessionKey: "agent:main:aa:audio-chat" },
      ),
    ).rejects.toThrow("workspace_not_found_or_inaccessible");
  });
});
