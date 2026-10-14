/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  // The real useGateway returns a stable context value; keep the mock stable too
  // so the load effect does not re-fire on every render.
  return { request, client: { status: "connected", request, on: () => () => {} } };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.client }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/FullscreenMdEditor", () => ({
  FullscreenMdEditor: ({
    fileName,
    value,
    onChange,
    onSave,
    onCancel,
    saveError,
  }: {
    fileName: string;
    value: string;
    onChange: (next: string) => void;
    onSave: () => void;
    onCancel: () => void;
    saveError: string | null;
  }) => (
    <div>
      <span>Editing {fileName}</span>
      <textarea
        aria-label="content"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {saveError ? <p>{saveError}</p> : null}
      <button type="button" onClick={onSave}>
        Save file
      </button>
      <button type="button" onClick={onCancel}>
        Cancel edit
      </button>
    </div>
  ),
}));

import InstructionsEditor from "@/components/InstructionsEditor";

const MISSING_SITE_FILE = {
  scope: "site",
  projectId: null,
  fileName: "ALL-AGENTS.md",
  filePath: "/data/state/ALL-AGENTS.md",
  exists: false,
  content: "",
  bytes: 0,
  revision: null,
  maxBytes: 25000,
};

beforeEach(() => {
  vi.clearAllMocks();
  state.request.mockReset();
});

describe("agents route ranking", () => {
  // Mirrors the two literal patterns App.tsx registers for the Agents section.
  function renderAgentRoutes(path: string) {
    return render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/agents" element={<div>Agents gallery</div>} />
          <Route path="/agents/all" element={<div>Site-wide instructions</div>} />
          <Route path="/agents/:name/*" element={<div>Agent detail</div>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it("routes /agents/all to the instructions tab, never to an agent named all", () => {
    renderAgentRoutes("/agents/all");
    expect(screen.getByText("Site-wide instructions")).toBeInTheDocument();
    expect(screen.queryByText("Agent detail")).not.toBeInTheDocument();
  });

  it("still routes a real agent id to the detail page", () => {
    renderAgentRoutes("/agents/scarlett");
    expect(screen.getByText("Agent detail")).toBeInTheDocument();
  });
});

describe("InstructionsEditor", () => {
  function renderEditor() {
    return render(
      <MemoryRouter>
        <InstructionsEditor
          target={{ scope: "site" }}
          surfaceLabel="Agents › All agents"
          description="Instructions in ALL-AGENTS.md are loaded for every agent on this Player One site, on every turn."
        />
      </MemoryRouter>,
    );
  }

  it("shows the filename, resolved path and the recurring-token warning", async () => {
    state.request.mockResolvedValue({ ok: true, payload: MISSING_SITE_FILE });
    renderEditor();

    expect(await screen.findByText("ALL-AGENTS.md")).toBeInTheDocument();
    expect(screen.getByText("/data/state/ALL-AGENTS.md")).toBeInTheDocument();
    expect(screen.getByText(/every line adds recurring prompt tokens/i)).toBeInTheDocument();
    expect(state.request).toHaveBeenCalledWith("instructions.get", { scope: "site" });
  });

  it("warns when the file on disk is longer than a prompt carries (#859)", async () => {
    const warning =
      "ALL-AGENTS.md is 25,088 characters, over the 25,000-character limit for always-on instructions, so characters " +
      "20,001 to 20,088 (88 characters) are left out of every prompt until it is shortened.";
    state.request.mockResolvedValue({
      ok: true,
      payload: { ...MISSING_SITE_FILE, exists: true, content: "x".repeat(25_088), promptWarning: warning },
    });
    renderEditor();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(warning);
    expect(alert).toHaveTextContent("Shorten it so every agent reads all of it.");
  });

  it("shows no warning for a file that fits", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: { ...MISSING_SITE_FILE, exists: true, content: "Be brief.", promptWarning: null },
    });
    renderEditor();

    expect(await screen.findByText("Be brief.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the runtime's refusal of a save over the limit, with what to cut (#859)", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "instructions.get") return { ok: true, payload: MISSING_SITE_FILE };
      return {
        ok: false,
        error: {
          message:
            "instruction_file_too_large: ALL-AGENTS.md is 27,310 characters; the limit is 25,000. " +
            "Shorten it by 2,310 characters (move detail into a skill or a referenced file) and save again.",
        },
      };
    });
    renderEditor();
    await clickEdit();
    fireEvent.change(screen.getByLabelText("content"), { target: { value: "x".repeat(27_310) } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    expect(
      await screen.findByText(
        "ALL-AGENTS.md is 27,310 characters; the limit is 25,000. Shorten it by 2,310 characters " +
          "(move detail into a skill or a referenced file) and save again.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("content")).toHaveValue("x".repeat(27_310));
  });

  async function clickEdit() {
    const button = await screen.findByRole("button", { name: /edit/i });
    await waitFor(() => expect(button).not.toBeDisabled());
    fireEvent.click(button);
    return button;
  }

  it("lets the operator write a missing file, which the save creates", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "instructions.get") return { ok: true, payload: MISSING_SITE_FILE };
      return {
        ok: true,
        payload: {
          ...MISSING_SITE_FILE,
          exists: true,
          content: "Answer in British English.\n",
          revision: "rev-1",
        },
      };
    });
    renderEditor();

    expect(await screen.findByText("Not created yet")).toBeInTheDocument();
    await clickEdit();
    fireEvent.change(screen.getByLabelText("content"), {
      target: { value: "Answer in British English." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("instructions.set", {
        scope: "site",
        content: "Answer in British English.",
        expectedRevision: null,
      }),
    );
    expect(await screen.findByText("Answer in British English.")).toBeInTheDocument();
  });

  it("sends the revision it loaded and explains a concurrent-write conflict", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "instructions.get") {
        return {
          ok: true,
          payload: {
            ...MISSING_SITE_FILE,
            exists: true,
            content: "Old rule.\n",
            revision: "rev-1",
          },
        };
      }
      return {
        ok: false,
        error: { message: "instruction_file_revision_conflict" },
      };
    });
    renderEditor();

    expect(await screen.findByText("Old rule.")).toBeInTheDocument();
    await clickEdit();
    fireEvent.change(screen.getByLabelText("content"), {
      target: { value: "New rule." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("instructions.set", {
        scope: "site",
        content: "New rule.",
        expectedRevision: "rev-1",
      }),
    );
    expect(await screen.findByText(/changed elsewhere since you opened it/i)).toBeInTheDocument();
  });

  it("keeps unsaved work when the operator declines the discard prompt", async () => {
    state.request.mockResolvedValue({ ok: true, payload: MISSING_SITE_FILE });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    renderEditor();

    await clickEdit();
    fireEvent.change(screen.getByLabelText("content"), {
      target: { value: "half-written rule" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));

    expect(confirmSpy).toHaveBeenCalled();
    expect(screen.getByLabelText("content")).toHaveValue("half-written rule");
    confirmSpy.mockRestore();
  });

  it("loads once for an inline target prop, instead of looping on every render", async () => {
    // Regression: `target` is passed as an object literal by both call sites,
    // so memoising the request params on the object identity rebuilt them on
    // every render and re-fired the load effect forever, hammering the runtime
    // and pinning the editor in its loading state.
    state.request.mockResolvedValue({ ok: true, payload: MISSING_SITE_FILE });
    const { rerender } = renderEditor();

    await screen.findByText("ALL-AGENTS.md");
    for (let i = 0; i < 5; i += 1) {
      rerender(
        <MemoryRouter>
          <InstructionsEditor
            target={{ scope: "site" }}
            surfaceLabel="Agents › All agents"
            description="Instructions in ALL-AGENTS.md are loaded for every agent on this Player One site, on every turn."
          />
        </MemoryRouter>,
      );
    }
    await waitFor(() => expect(screen.getByText("ALL-AGENTS.md")).toBeInTheDocument());

    const loads = state.request.mock.calls.filter(([method]) => method === "instructions.get");
    expect(loads).toHaveLength(1);
  });

  it("reloads exactly once when the target scope actually changes", async () => {
    state.request.mockResolvedValue({ ok: true, payload: MISSING_SITE_FILE });
    const { rerender } = renderEditor();
    await screen.findByText("ALL-AGENTS.md");

    rerender(
      <MemoryRouter>
        <InstructionsEditor
          target={{ scope: "project", projectId: "project-9" }}
          surfaceLabel="Manage Project > Instructions"
          description="Project instructions."
        />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("instructions.get", {
        scope: "project",
        projectId: "project-9",
      }),
    );
    const loads = state.request.mock.calls.filter(([method]) => method === "instructions.get");
    expect(loads).toHaveLength(2);
  });

  it("targets the selected project for the project scope", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: {
        ...MISSING_SITE_FILE,
        scope: "project",
        projectId: "project-1",
        fileName: "PROJECT-AGENTS.md",
        filePath: "/data/state/projects/project-1/PROJECT-AGENTS.md",
      },
    });
    render(
      <MemoryRouter>
        <InstructionsEditor
          target={{ scope: "project", projectId: "project-1" }}
          surfaceLabel="Manage Project > Instructions"
          description="Instructions in PROJECT-AGENTS.md are loaded for every agent and chat in this project."
        />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("instructions.get", {
        scope: "project",
        projectId: "project-1",
      }),
    );
    expect(
      await screen.findByText("/data/state/projects/project-1/PROJECT-AGENTS.md"),
    ).toBeInTheDocument();
  });
});
