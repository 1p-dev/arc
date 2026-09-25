/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));
vi.mock("@/components/FullscreenMdEditor", () => ({
  FullscreenMdEditor: ({ value, onChange, onSave }: { value: string; onChange: (next: string) => void; onSave: () => void }) => (
    <div>
      <textarea aria-label="content" value={value} onChange={(event) => onChange(event.target.value)} />
      <button type="button" onClick={onSave}>
        Save file
      </button>
    </div>
  ),
}));

import { GatewayContext } from "@/gateway/store";
import { InfoTab } from "@/pages/AgentDetail";

/**
 * The agent page's Info tab after USER.md was retired (operator, 2026-09-23:
 * "we also need to remove 'user' from the agents page"): it shows the agent's
 * Role and AGENTS.md files only, never reads USER.md, and where the User tab
 * was, one line links to the operator's contact card, whose notes every agent
 * reads instead.
 */

afterEach(cleanup);

function base64(text: string): string {
  return btoa(unescape(encodeURIComponent(text)));
}

function renderInfo(initialSubTab?: string, showOperatorNotesLink?: boolean) {
  const request = vi.fn((method: string, params?: { path?: string }) => {
    if (method === "workspace.files.download") {
      return Promise.resolve({ ok: true, payload: { contentBase64: base64(`# ${params?.path}`) } });
    }
    throw new Error(`Unexpected request ${method}`);
  });
  render(
    <MemoryRouter>
      <GatewayContext.Provider value={{ status: "connected", request } as never}>
        <InfoTab workspaceId="ws-agent" initialSubTab={initialSubTab} showOperatorNotesLink={showOperatorNotesLink} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return request;
}

describe("the agent page's Info files", () => {
  it("has no User tab and does not read USER.md", async () => {
    const request = renderInfo();
    await waitFor(() => expect(screen.getByRole("heading", { name: "ROLE.md" })).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Role" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Agents" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "User" })).not.toBeInTheDocument();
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

  it("opens an old /info/user link on the Role file", async () => {
    renderInfo("user");
    await waitFor(() => expect(screen.getByRole("heading", { name: "ROLE.md" })).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Role" })).toHaveClass("bg-primary");
  });

  it("warns on the Agents file when every prompt cuts it (#859)", async () => {
    const warning =
      "AGENTS.md is 20,088 characters, over the 20,000-character limit for always-on instructions, so characters " +
      "16,001 to 16,088 (88 characters) are left out of every prompt until it is shortened.";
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
          <InfoTab workspaceId="ws-agent" initialSubTab="agents" />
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

  it("warns at the moment a save makes the Agents file too long for the prompt (#859)", async () => {
    const warning = "AGENTS.md is 20,088 characters, over the 20,000-character limit for always-on instructions.";
    const request = vi.fn((method: string, params?: { path?: string }) => {
      if (method === "workspace.files.download") {
        return Promise.resolve({ ok: true, payload: { contentBase64: base64(`# ${params?.path}`) } });
      }
      if (method === "workspace.files.upload") {
        return Promise.resolve({ ok: true, payload: { path: params?.path, warning } });
      }
      throw new Error(`Unexpected request ${method}`);
    });
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request } as never}>
          <InfoTab workspaceId="ws-agent" initialSubTab="agents" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: "AGENTS.md" })).toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /edit/i }));
    fireEvent.click(screen.getByRole("button", { name: "Edit anyway" }));
    fireEvent.change(screen.getByLabelText("content"), { target: { value: "x".repeat(20_088) } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(warning);
    expect(toasts.warning).toHaveBeenCalledWith("Saved, but this file is too long for the prompt.", {
      description: warning,
    });
  });

  it("warns on the Role file the same way when every prompt cuts it (#865)", async () => {
    const warning =
      "ROLE.md is 20,088 characters, over the 20,000-character limit for always-on instructions, so characters " +
      "16,001 to 16,088 (88 characters) are left out of every prompt until it is shortened.";
    const request = vi.fn((method: string, params?: { path?: string }) => {
      if (method === "workspace.files.download") {
        return Promise.resolve({
          ok: true,
          payload: { contentBase64: base64(`# ${params?.path}`), ...(params?.path === "ROLE.md" ? { warning } : {}) },
        });
      }
      throw new Error(`Unexpected request ${method}`);
    });
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request } as never}>
          <InfoTab workspaceId="ws-agent" initialSubTab="role" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(warning);
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });
});
