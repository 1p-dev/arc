import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";

const ensureSandboxWorkspaceForSession = vi.hoisted(() => vi.fn());
const jailedAgents = vi.hoisted(() => new Set<string>());

vi.mock("../../agents/sandbox.js", () => ({
  ensureSandboxWorkspaceForSession,
}));

vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => jailedAgents.has(agentId ?? ""),
}));

import { chatUploadFolderName } from "../../agents/sandbox/chat-uploads.js";
import { createReplyMediaPathNormalizer } from "./reply-media-paths.js";

describe("createReplyMediaPathNormalizer", () => {
  beforeEach(() => {
    ensureSandboxWorkspaceForSession.mockReset().mockResolvedValue(null);
    jailedAgents.clear();
  });

  it("resolves workspace-relative media against the agent workspace", async () => {
    const normalize = createReplyMediaPathNormalizer({
      cfg: {},
      sessionKey: "session-key",
      workspaceDir: "/tmp/agent-workspace",
    });

    const result = await normalize({
      mediaUrls: ["./out/photo.png"],
    });

    expect(result).toMatchObject({
      mediaUrl: path.join("/tmp/agent-workspace", "out", "photo.png"),
      mediaUrls: [path.join("/tmp/agent-workspace", "out", "photo.png")],
    });
  });

  it("maps sandbox-relative media back to the host sandbox workspace", async () => {
    ensureSandboxWorkspaceForSession.mockResolvedValue({
      workspaceDir: "/tmp/sandboxes/session-1",
      containerWorkdir: "/workspace",
    });
    const normalize = createReplyMediaPathNormalizer({
      cfg: {},
      sessionKey: "session-key",
      workspaceDir: "/tmp/agent-workspace",
    });

    const result = await normalize({
      mediaUrls: ["./out/photo.png", "file:///workspace/screens/final.png"],
    });

    expect(result).toMatchObject({
      mediaUrl: path.join("/tmp/sandboxes/session-1", "out", "photo.png"),
      mediaUrls: [
        path.join("/tmp/sandboxes/session-1", "out", "photo.png"),
        path.join("/tmp/sandboxes/session-1", "screens", "final.png"),
      ],
    });
  });

  describe("a jailed agent's reply", () => {
    const chatA = "agent:visitors:telegram:direct:111";
    const chatB = "agent:visitors:telegram:direct:222";
    const sandboxRoot = "/tmp/sandboxes/visitors";
    let stateDir: string;

    beforeEach(() => {
      // Chat folders are named under the instance identity's key.
      stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "reply-media-paths-"));
      vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
      expect(loadA2aInstanceIdentity().ok).toBe(true);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      fs.rmSync(stateDir, { recursive: true, force: true });
    });

    const media = () => [
      `media/inbound/${chatUploadFolderName(chatA)}/passport---0001.pdf`,
      `./media/inbound/${chatUploadFolderName(chatB)}/../${chatUploadFolderName(chatA)}/passport---0001.pdf`,
      "media/inbound/old-upload---0003.pdf",
      `media/inbound/${chatUploadFolderName(chatB)}/receipt---0002.pdf`,
      "KNOWLEDGE/brochure.pdf",
      "attachments/2026/oct/20/operator-plan.pdf",
    ];

    const normalizeFor = async (sessionKey: string) => {
      ensureSandboxWorkspaceForSession.mockResolvedValue({ workspaceDir: sandboxRoot, containerWorkdir: "/workspace" });
      const normalize = createReplyMediaPathNormalizer({ cfg: {}, sessionKey, workspaceDir: "/tmp/agent-workspace" });
      return (await normalize({ mediaUrls: media() })).mediaUrls;
    };

    it("sends only its own chat's uploads, dropping another chat's, the old shared folder's and the operator's", async () => {
      jailedAgents.add("visitors");

      expect(await normalizeFor(chatB)).toEqual([
        path.join(sandboxRoot, "media", "inbound", chatUploadFolderName(chatB)!, "receipt---0002.pdf"),
        path.join(sandboxRoot, "KNOWLEDGE", "brochure.pdf"),
      ]);
    });

    it("leaves an agent that is not jailed sending every file it names, as before", async () => {
      expect(await normalizeFor(chatB)).toHaveLength(5);
    });
  });
});
