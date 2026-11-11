/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));
vi.mock("@/components/FullscreenMdEditor", () => ({
  FullscreenMdEditor: ({
    value,
    onChange,
    onSave,
    saveError,
  }: {
    value: string;
    onChange: (next: string) => void;
    onSave: () => void;
    saveError: string | null;
  }) => (
    <div>
      <textarea aria-label="content" value={value} onChange={(event) => onChange(event.target.value)} />
      {saveError ? <p data-testid="save-error">{saveError}</p> : null}
      <button type="button" onClick={onSave}>
        Save file
      </button>
    </div>
  ),
}));

import { GatewayContext } from "@/gateway/store";
import { InfoTab } from "@/pages/AgentDetail";
import { INFO_FILES, infoFileFromPath } from "@/pages/agents/agent-page-subtabs";

/**
 * The agent page's Info tab after USER.md was retired (operator, 2026-09-23:
 * "we also need to remove 'user' from the agents page"): it shows the agent's
 * Role and AGENTS.md files only, never reads USER.md, and where the User tab
 * was, one line links to the operator's contact card, whose notes every agent
 * reads instead. The page draws the files' submenu and reads the file from
 * the URL (`/agents/<id>/info/<file>`); the tab shows the file it is given.
 */

afterEach(cleanup);

function base64(text: string): string {
  return btoa(unescape(encodeURIComponent(text)));
}

function renderInfo(segment?: string, showOperatorNotesLink?: boolean) {
  const request = vi.fn((method: string, params?: { path?: string }) => {
    if (method === "workspace.files.download") {
      return Promise.resolve({ ok: true, payload: { contentBase64: base64(`# ${params?.path}`) } });
    }
    throw new Error(`Unexpected request ${method}`);
  });
  render(
    <MemoryRouter>
      <GatewayContext.Provider value={{ status: "connected", request } as never}>
        <InfoTab workspaceId="ws-agent" activeFile={infoFileFromPath(segment)} showOperatorNotesLink={showOperatorNotesLink} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return request;
}

describe("the agent page's Info files", () => {
  it("has no User tab and does not read USER.md", async () => {
    const request = renderInfo();
    await waitFor(() => expect(screen.getByRole("heading", { name: "ROLE.md" })).toBeInTheDocument());
    expect(INFO_FILES.map((file) => file.label)).toEqual(["Role", "Instructions"]);
    const paths = request.mock.calls.map(([, params]) => params?.path);
    expect(paths).toEqual(expect.arrayContaining(["ROLE.md", "AGENTS.md"]));
    expect(paths).not.toContain("USER.md");
  });

  it("links to the operator's contact card where the User tab was", async () => {
    renderInfo();
    const link = await screen.findByRole("link", { name: "your contact card" });
    expect(link).toHaveAttribute("href", "/manage/contacts");
    expect(link.closest("[data-operator-notes-link]")).toHaveTextContent("Notes about you are on your contact card");
  });

  it("leaves the link out for an agent that runs on another installation", async () => {
    renderInfo(undefined, false);
    await waitFor(() => expect(screen.getByRole("heading", { name: "ROLE.md" })).toBeInTheDocument());
    expect(screen.queryByRole("link", { name: "your contact card" })).not.toBeInTheDocument();
  });

  it("opens /info/agents, the address before the rename, on the Instructions file", () => {
    expect(infoFileFromPath("agents")).toBe("AGENTS.md");
    expect(infoFileFromPath("instructions")).toBe("AGENTS.md");
  });

  it("opens an old /info/user link on the Role file", async () => {
    expect(infoFileFromPath("user")).toBe("ROLE.md");
    renderInfo("user");
    await waitFor(() => expect(screen.getByRole("heading", { name: "ROLE.md" })).toBeInTheDocument());
  });

  it("warns on the Agents file when every prompt cuts it (#859)", async () => {
    const warning =
      "AGENTS.md is 25,088 characters, over the 25,000-character limit for always-on instructions, so characters " +
      "20,001 to 20,088 (88 characters) are left out of every prompt until it is shortened.";
    const request = vi.fn((method: string, params?: { path?: string }) => {
      if (method === "workspace.files.download") {
        return Promise.resolve({
          ok: true,
          payload: {
            contentBase64: base64(`# ${params?.path}`),
            ...(params?.path === "AGENTS.md" ? { warning } : {}),
          },
        });
      }
      throw new Error(`Unexpected request ${method}`);
    });
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request } as never}>
          <InfoTab workspaceId="ws-agent" activeFile="AGENTS.md" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(warning);
    expect(alert).toHaveTextContent("Shorten it so the agent reads all of it.");
  });

  it("shows no warning on a file the prompt carries whole", async () => {
    renderInfo("agents");
    await waitFor(() => expect(screen.getByRole("heading", { name: "AGENTS.md" })).toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the refusal of a save over the limit and keeps the operator's text in the editor", async () => {
    const refusal =
      "AGENTS.md is 27,310 characters; the limit is 25,000. Shorten it by 2,310 characters " +
      "(move detail into a skill or a referenced file) and save again.";
    const request = vi.fn((method: string, params?: { path?: string }) => {
      if (method === "workspace.files.download") {
        return Promise.resolve({ ok: true, payload: { contentBase64: base64(`# ${params?.path}`) } });
      }
      if (method === "workspace.files.upload") {
        return Promise.resolve({ ok: false, payload: { error: "instruction_file_too_large", message: refusal } });
      }
      throw new Error(`Unexpected request ${method}`);
    });
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request } as never}>
          <InfoTab workspaceId="ws-agent" activeFile="AGENTS.md" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: "AGENTS.md" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /edit/i }));
    fireEvent.click(screen.getByRole("button", { name: "Edit anyway" }));
    const edit = "x".repeat(27_310);
    fireEvent.change(screen.getByLabelText("content"), { target: { value: edit } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    expect(await screen.findByTestId("save-error")).toHaveTextContent(refusal);
    // Never lose the operator's edit: the editor stays open with their text.
    expect(screen.getByLabelText("content")).toHaveValue(edit);
    expect(toasts.warning).not.toHaveBeenCalled();
  });

  it("warns on the Role file the same way when every prompt cuts it (#865)", async () => {
    const warning =
      "ROLE.md is 25,088 characters, over the 25,000-character limit for always-on instructions, so characters " +
      "20,001 to 20,088 (88 characters) are left out of every prompt until it is shortened.";
    const request = vi.fn((method: string, params?: { path?: string }) => {
      if (method === "workspace.files.download") {
        return Promise.resolve({
          ok: true,
          payload: { contentBase64: base64(`# ${params?.path}`), ...(params?.path === "ROLE.md" ? { warning } : {}) },
        });
      }
      throw new Error(`Unexpected request ${method}`);
    });
    const view = (file: "ROLE.md" | "AGENTS.md") => (
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request } as never}>
          <InfoTab workspaceId="ws-agent" activeFile={file} />
        </GatewayContext.Provider>
      </MemoryRouter>
    );
    const { rerender } = render(view("ROLE.md"));

    expect(await screen.findByRole("alert")).toHaveTextContent(warning);
    // The submenu moves to the Agents file; its warning is the file's own.
    rerender(view("AGENTS.md"));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });
});
