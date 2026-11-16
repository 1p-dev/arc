/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { GatewayContext } from "@/gateway/store";
import { AgentSkillsImport } from "@/pages/agents/AgentSkillsImport";

/**
 * Skills -> Import on the agent page (operator, 2026-11-11: "tiny header").
 * The section had a 14px h3 and a 12px line as its only header; it now has
 * the agent page's one section header (an h2 and one line of explanation,
 * with no count, as it is a form and not a list), and its tips are a plain
 * list instead of a tinted panel. What importing does is unchanged: a link
 * starts the import chat as it is, and a chosen file is uploaded to a
 * `tmp/skill-import-*` folder in the agent's workspace first.
 */

afterEach(cleanup);

function renderImport(props: { workspaceId?: string; withChat?: boolean } = {}) {
  const request = vi.fn(() => Promise.resolve({ ok: true, payload: {} }));
  const onStartImportChat = vi.fn();
  render(
    <GatewayContext.Provider value={{ status: "connected", request } as never}>
      <AgentSkillsImport
        agentId="writer"
        workspaceId={"workspaceId" in props ? props.workspaceId : "ws-writer"}
        onStartImportChat={props.withChat === false ? undefined : onStartImportChat}
      />
    </GatewayContext.Provider>,
  );
  return { request, onStartImportChat };
}

describe("the agent's Skills > Import section", () => {
  it("has the page's section header: an h2 and one line of explanation, with no count", () => {
    renderImport();
    const section = screen.getByTestId("agent-skills-import");
    const heading = within(section).getByRole("heading", { level: 2, name: "Import a skill" });
    expect(heading).toHaveClass("text-xl", "font-semibold");
    const header = heading.closest("header")!;
    expect(header).toHaveTextContent("checks the skill for security problems");
    expect(header.querySelector("[data-section-count]")).toBeNull();
  });

  it("draws no panel inside the page: the tips are a plain list under their own heading", () => {
    renderImport();
    const section = screen.getByTestId("agent-skills-import");
    expect(section.className).not.toMatch(/bg-card|shadow-surface/);
    const tips = within(section).getByRole("heading", { level: 3, name: "Before you import" });
    expect(tips.parentElement!.className).not.toMatch(/bg-|border|shadow/);
    expect(section.querySelector("[data-notice], [role='note']")).toBeNull();
  });

  it("starts the import chat with a pasted link, and only with a link", () => {
    const { onStartImportChat, request } = renderImport();
    const input = screen.getByPlaceholderText(/paste a link to a skill/i);
    const button = screen.getByRole("button", { name: "Import" });
    expect(input).toHaveClass("h-8", "text-xs");
    expect(button).toHaveClass("h-8", "text-xs");

    fireEvent.change(input, { target: { value: "not a link" } });
    expect(button).toBeDisabled();

    fireEvent.change(input, { target: { value: " https://example.com/SKILL.md " } });
    fireEvent.click(button);
    expect(onStartImportChat).toHaveBeenCalledTimes(1);
    const [{ key, message }] = onStartImportChat.mock.calls[0];
    expect(key).toMatch(/^agent:writer:aa:/);
    expect(message).toContain("URL: https://example.com/SKILL.md");
    expect(request).not.toHaveBeenCalled();
    expect(input).toHaveValue("");
  });

  it("uploads a chosen file to the agent's workspace, then starts the chat", async () => {
    const { onStartImportChat, request } = renderImport();
    const file = new File(["# skill"], "SKILL.md", { type: "text/markdown" });
    // jsdom's File has no arrayBuffer().
    Object.defineProperty(file, "arrayBuffer", { value: () => Promise.resolve(new TextEncoder().encode("# skill").buffer) });
    fireEvent.change(screen.getByTestId("skill-import-file-input"), { target: { files: [file] } });

    await waitFor(() => expect(onStartImportChat).toHaveBeenCalledTimes(1));
    expect(request).toHaveBeenCalledWith(
      "workspace.files.upload",
      expect.objectContaining({ workspaceId: "ws-writer", path: expect.stringMatching(/^tmp\/skill-import-\d+\/SKILL\.md$/), overwrite: true }),
    );
    expect(onStartImportChat.mock.calls[0][0].message).toContain("Files: SKILL.md");
  });

  it("says why when the agent has no workspace", () => {
    renderImport({ workspaceId: undefined });
    expect(screen.getByRole("heading", { level: 2, name: "Import a skill" })).toBeInTheDocument();
    expect(screen.getByText("This agent has no workspace, and importing needs one.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import" })).not.toBeInTheDocument();
  });
});
