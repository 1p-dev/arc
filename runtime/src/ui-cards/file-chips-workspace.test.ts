/**
 * The workspace a card's files are in, as `ui.cards.get` names it for the chat to open a file: the card's own project's
 * workspace, held at `ui_show`, never the project the chat was moved to later; else the agent's own; and only one the
 * card's agent may use, in a chat that is not closed to it. The collaborators are the function's deps.
 */

import { describe, expect, it, vi } from "vitest";
import { cardFilesWorkspace, type FilesWorkspaceDeps } from "./file-chips-workspace.js";
import type { CardRecord } from "./types.js";

// The defaults reach the workspace tools and the access rules; every case here hands in its own.
vi.mock("../workspaces/tools/shared.js", () => ({ resolveToolWorkspaceId: vi.fn() }));
vi.mock("../workspaces/access.js", () => ({ requireWorkspaceAccess: vi.fn() }));

const FILES_SPEC: CardRecord["spec"] = {
  components: [
    { id: "root", component: "Column", children: ["files"] },
    {
      id: "files",
      component: "ChoicePicker",
      displayStyle: "files",
      variant: "multipleSelection",
      options: { path: "/offered" },
      value: { path: "/kept" },
    },
  ],
};

function card(over: Partial<CardRecord> = {}): Pick<CardRecord, "spec" | "sessionKey" | "ownerAgentId" | "projectId"> {
  return {
    spec: FILES_SPEC,
    sessionKey: "agent:mailer:aa:draft",
    ownerAgentId: "mailer",
    projectId: "p-shown",
    ...over,
  };
}

function deps(over: Partial<FilesWorkspaceDeps> = {}): FilesWorkspaceDeps {
  return {
    projectWorkspace: vi.fn((projectId: string) => (projectId === "p-shown" ? "ws-shown" : `ws-${projectId}`)),
    agentWorkspace: vi.fn(() => "ws-agent"),
    canUse: vi.fn(async () => true),
    closedChat: vi.fn(() => false),
    ...over,
  };
}

describe("the workspace a card's files are in", () => {
  it("is the card's own project's workspace, held when it was shown, checked for the card's agent", async () => {
    const d = deps();
    expect(await cardFilesWorkspace(card(), d)).toBe("ws-shown");
    expect(d.projectWorkspace).toHaveBeenCalledWith("p-shown");
    expect(d.canUse).toHaveBeenCalledWith("ws-shown", {
      sessionKey: "agent:mailer:aa:draft",
      agentId: "mailer",
      projectId: "p-shown",
    });
  });

  it("is the agent's own workspace for a card shown with no project, or in the default project", async () => {
    expect(await cardFilesWorkspace(card({ projectId: null }), deps())).toBe("ws-agent");
    expect(await cardFilesWorkspace(card({ projectId: "00000000-0000-0000-0000-000000000000" }), deps())).toBe(
      "ws-agent",
    );
  });

  it("is none for a card shown in a project that is gone or has no workspace now, never the agent's own", async () => {
    const d = deps({ projectWorkspace: () => null });
    expect(await cardFilesWorkspace(card(), d)).toBeNull();
    expect(d.agentWorkspace).not.toHaveBeenCalled();
  });

  it("is none when the card's agent may not use it", async () => {
    expect(await cardFilesWorkspace(card(), deps({ canUse: async () => false }))).toBeNull();
  });

  it("is none in a chat closed to it (a hosted A2A chat, a jailed agent's chat), and never looked up there", async () => {
    const d = deps({ closedChat: () => true });
    expect(await cardFilesWorkspace(card(), d)).toBeNull();
    expect(d.projectWorkspace).not.toHaveBeenCalled();
  });

  it("is none, and never looked up, for a card that offers no files", async () => {
    const d = deps();
    expect(await cardFilesWorkspace(card({ spec: { components: [] } }), d)).toBeNull();
    expect(d.projectWorkspace).not.toHaveBeenCalled();
    expect(d.agentWorkspace).not.toHaveBeenCalled();
  });
});
