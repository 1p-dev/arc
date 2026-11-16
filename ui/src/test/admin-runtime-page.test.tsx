/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPromptCaptureCache } from "@/hooks/usePromptCaptureEnabled";

/**
 * Admin › Runtime (`/admin/gateway`), its own page since 2026-11-15: Connection, Versions, Restart and caches, and
 * Advanced, each under its own heading. Every control does what it did as a branch of Settings.tsx: the restart asks
 * first, the flush does not, the switches are this browser's, and the versions are read on arrival.
 */

const state = vi.hoisted(() => ({
  request: vi.fn(async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => ({ ok: true, payload: {} })),
}));
const gateway = vi.hoisted(() => ({
  request: (method: string, params?: Record<string, unknown>) => state.request(method, params),
  on: () => () => {},
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
  useServerInfo: () => ({ version: "4.0.30", host: "mai", connId: "c1" }),
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "eira" }, { id: "bay" }] }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { DevModeProvider } from "@/contexts/DevModeContext";
import AdminRuntime from "@/pages/admin/AdminRuntime";

function answer(versions: unknown = { gateway: "4.0.31", fold: "0.5.14", search: "1.8.2" }) {
  state.request.mockImplementation(async (method: string) => {
    if (method === "platform.versions") {
      if (versions instanceof Error) throw versions;
      return { ok: true, payload: versions };
    }
    if (method === "job.ping") return { ok: true, payload: { ok: true, jobCount: 0, build: { commit: "aab5b449c0", builtAt: "2026-11-15T12:00:00Z" } } };
    if (method === "observe.enabled") return { ok: true, payload: { enabled: false } };
    return { ok: true, payload: {} };
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/admin/gateway"]}>
      <DevModeProvider>
        <AdminRuntime />
      </DevModeProvider>
    </MemoryRouter>,
  );
}

const calls = (method: string) => state.request.mock.calls.filter(([name]) => name === method);

beforeEach(() => {
  state.request.mockReset();
  clearPromptCaptureCache();
  document.cookie = "aa-dev-mode=0; path=/";
  localStorage.clear();
  answer();
});

afterEach(() => {
  cleanup();
});

describe("Admin › Runtime", () => {
  it("has its four sections under their own headings", async () => {
    renderPage();
    expect(screen.getByRole("heading", { level: 1, name: "Runtime" })).toBeTruthy();
    for (const name of ["Connection", "Versions", "Restart and caches", "Advanced"]) {
      expect(screen.getByRole("heading", { level: 2, name })).toBeTruthy();
    }
    await waitFor(() => expect(calls("platform.versions")).toHaveLength(1));
  });

  it("reads the versions on arrival, with the build, and says which part did not answer", async () => {
    renderPage();
    const versions = screen.getByRole("region", { name: "Versions" });
    await waitFor(() => expect(within(versions).getByText("v4.0.31")).toBeTruthy());
    expect(within(versions).getByText("v0.5.14")).toBeTruthy();
    // Voice did not answer.
    expect(within(versions).getAllByText("Not available")).toHaveLength(1);
    expect(within(versions).getByText(/^Build aab5b449c0/)).toBeTruthy();
  });

  it("falls back to the connection's version for the runtime when the read has none", async () => {
    answer({ fold: "0.5.14" });
    renderPage();
    const versions = screen.getByRole("region", { name: "Versions" });
    await waitFor(() => expect(within(versions).getByText("v4.0.30")).toBeTruthy());
  });

  it("says when the versions could not be read, and Try again reads them again", async () => {
    answer(new Error("socket closed"));
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The versions could not be read.");
    answer();
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText("v4.0.31")).toBeTruthy());
    expect(calls("platform.versions")).toHaveLength(2);
  });

  it("asks before a restart: Cancel sends nothing, Restart sends one", async () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Restart runtime" }));
    const question = await screen.findByRole("alertdialog");
    expect(within(question).getByText("Restart the runtime?")).toBeTruthy();
    fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("gateway.restart")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Restart runtime" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(calls("gateway.restart")).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Restarting…" })).toBeDisabled();
  });

  it("flushes the caches at once, and says Flushed", async () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Flush caches" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Flushed" })).toBeTruthy());
    expect(calls("models.flushCaches")).toHaveLength(1);
  });

  it("turns Advanced on from its switch, which brings Prompt capture", async () => {
    renderPage();
    expect(screen.queryByRole("switch", { name: "Prompt capture" })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Advanced" }));
    expect(await screen.findByRole("switch", { name: "Prompt capture" })).toBeTruthy();
    expect(document.cookie).toContain("aa-dev-mode=1");
  });

  it("keeps the session key and language in this browser", async () => {
    renderPage();
    fireEvent.change(screen.getByRole("textbox", { name: "Session key" }), { target: { value: "team-agent-ops" } });
    await waitFor(() => expect(JSON.parse(localStorage.getItem("oc:gateway") ?? "{}").sessionKey).toBe("team-agent-ops"));
    expect(screen.getByRole("textbox", { name: "Language" })).toHaveValue("English");
  });
});
