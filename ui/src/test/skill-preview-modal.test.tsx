/** @vitest-environment jsdom */

import { createContext, useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: {},
  listSkillFiles: vi.fn(),
  readSkillFile: vi.fn(),
  fetchSkillNotes: vi.fn(),
}));

vi.mock("@/gateway/store", () => ({
  GatewayContext: createContext(state.gateway),
}));
vi.mock("@/monitors/hooks", () => ({
  listSkillFiles: state.listSkillFiles,
  readSkillFile: state.readSkillFile,
  fetchSkillNotes: state.fetchSkillNotes,
}));
vi.mock("@/components/workspace/FileViewer", () => ({
  default: ({ fileName, content }: { fileName: string; content: string }) => (
    <output aria-label="File preview">
      {fileName}:{content}
    </output>
  ),
}));

import SkillPreviewModal from "@/components/skills/SkillPreviewModal";

beforeEach(() => {
  vi.clearAllMocks();
  state.listSkillFiles.mockResolvedValue([
    { path: "references/notes.md", size: 10 },
    { path: "SKILL.md", size: 20 },
  ]);
  state.readSkillFile.mockResolvedValue({
    path: "SKILL.md",
    encoding: "utf8",
    content: "Project instructions",
  });
  state.fetchSkillNotes.mockResolvedValue({ sources: [] });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

describe("SkillPreviewModal", () => {
  it("keeps every project preview request in its project and library scope", async () => {
    const scope = {
      kind: "project" as const,
      projectId: "project-a",
      library: "skill-data" as const,
    };
    render(
      <SkillPreviewModal
        skill={{ name: "routed-child", category: "custom" }}
        scope={scope}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(state.listSkillFiles).toHaveBeenCalledWith(
      state.gateway,
      "routed-child",
      scope,
    );
    await waitFor(() =>
      expect(state.readSkillFile).toHaveBeenCalledWith(
        state.gateway,
        "routed-child",
        "SKILL.md",
        scope,
      ),
    );
    const fileButtons = screen.getAllByRole("button").filter((button) =>
      ["SKILL.md", "references/notes.md"].includes(button.textContent ?? ""),
    );
    expect(fileButtons[0]).toHaveTextContent("SKILL.md");
    expect(await screen.findByLabelText("File preview")).toHaveTextContent(
      "SKILL.md:Project instructions",
    );
  });

  it("traps focus, restores it on close, and provides mobile-sized controls", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open preview
          </button>
          <SkillPreviewModal
            skill={open ? { name: "demo", category: "custom" } : null}
            scope={{ kind: "global" }}
            onClose={() => setOpen(false)}
          />
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Open preview" });
    trigger.focus();
    fireEvent.click(trigger);

    const close = await screen.findByRole("button", {
      name: "Close skill preview",
    });
    expect(close).toHaveFocus();
    expect(close).toHaveClass("h-11", "w-11");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it("shows the skill's notes grouped by where they live, agent notes under the agent's name", async () => {
    state.fetchSkillNotes.mockResolvedValue({
      agentId: "rita",
      sources: [
        {
          kind: "shared",
          entries: [
            { text: "Chase on the due date, not the day after.", date: "2026-08-14" },
            { text: "Always attach the original invoice.", date: null },
          ],
        },
        {
          kind: "agent",
          entries: [{ text: "Rita pays on the 1st.", date: "2026-08-20" }],
        },
      ],
    });

    const scope = { kind: "workspace" as const, workspaceDir: "/w", agentId: undefined };
    render(
      <SkillPreviewModal
        skill={{ name: "invoice-chasing", category: "custom" }}
        scope={scope}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Notes" })).toBeInTheDocument();
    expect(state.fetchSkillNotes).toHaveBeenCalledWith(
      state.gateway,
      "invoice-chasing",
      scope,
    );
    expect(
      screen.getByText(/Corrections your agents have collected while using this skill/),
    ).toBeInTheDocument();
    expect(await screen.findByText("Shared")).toBeInTheDocument();
    expect(screen.getByText("rita")).toBeInTheDocument();
    expect(
      screen.getByText("Chase on the due date, not the day after."),
    ).toBeInTheDocument();
    expect(screen.getByText("2026-08-14")).toBeInTheDocument();
    expect(screen.getByText("Rita pays on the 1st.")).toBeInTheDocument();
    expect(screen.queryByText("No notes yet.")).not.toBeInTheDocument();
  });

  it("says so plainly when a skill has collected no notes", async () => {
    render(
      <SkillPreviewModal
        skill={{ name: "demo", category: "custom" }}
        scope={{ kind: "global" }}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText("No notes yet.")).toBeInTheDocument();
    expect(screen.queryByText("Shared")).not.toBeInTheDocument();
  });
});
