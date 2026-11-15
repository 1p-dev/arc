/** @vitest-environment jsdom */

import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Fold Community page (Admin › Memory, /admin/fold), redesigned on
 * 2026-11-15: the page names the Fold it shows (Frank's names: Fold Community
 * is the open-source Fold this instance bundles or connects to, Fold alone is
 * the cloud), its server line never shows more of the server's address than
 * its host, and Resume all is offered only while something is paused.
 */
const state = vi.hoisted(() => {
  const item = {
    runtime_id: "rt-mai",
    project_id: "f-mai",
    name: "Mai Memory",
    memory_count: 4210,
    associations: { projects: [{ id: "p-mai", name: "Mai" }], memory_spaces: [{ slug: "engram", title: "Mai Memory" }] },
  };
  const s = {
    status: { configured: true, url: "http://fold:8765", healthy: true, version: "0.5.14" } as Record<string, unknown>,
    paused: false,
    configured: true,
    gateway: {
      on: () => () => {},
      request: async (method: string) => {
        if (method === "fold.status") return { ok: true, payload: s.status };
        if (method === "fold.runtime.list") {
          return { ok: true, payload: s.configured ? { items: [item], unavailable: 0, configured: true } : { items: [], configured: false } };
        }
        if (method === "fold.runtime.health") {
          return { ok: true, payload: { items: [{ runtime_id: "rt-mai", ok: true, health: { status: s.paused ? "indexing_paused" : "ready" } }] } };
        }
        if (method === "fold.runtime.usage") {
          return {
            ok: true,
            payload: { items: [{ runtime_id: "rt-mai", usage: { totals: { total_tokens: 1200 } } }], aggregate: { totals: { total_tokens: 1200 } } },
          };
        }
        return { ok: true, payload: {} };
      },
    },
  };
  return s;
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: () => undefined }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: () => undefined }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import Fold from "@/pages/Fold";

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/admin/fold"]}>
      <Fold />
    </MemoryRouter>,
  );
}

describe("Fold Community page", () => {
  beforeEach(() => {
    state.status = { configured: true, url: "http://fold:8765", healthy: true, version: "0.5.14" };
    state.paused = false;
    state.configured = true;
  });

  it("is titled Fold Community and says what Fold Community is", async () => {
    renderPage();
    expect(screen.getByRole("heading", { level: 1, name: "Fold Community" })).toBeTruthy();
    expect(screen.getByText(/^Fold Community is the open-source Fold this instance runs or connects to/)).toBeTruthy();
    await screen.findByRole("heading", { name: "Mai Memory" });
  });

  it("shows the server's state and host, never a sign-in in its address", async () => {
    state.status = { configured: true, url: "https://admin:s3cret@fold.example.test:8765/api", healthy: true, version: "0.5.14" }; // secret-scan-ok: a fake sign-in the page must never show
    renderPage();
    const status = within(await screen.findByRole("region", { name: "Status" }));
    await status.findByText("Running");
    expect(status.getByText("Version 0.5.14")).toBeTruthy();
    expect(status.getByText("Server fold.example.test:8765")).toBeTruthy();
    expect(document.body.textContent).not.toContain("s3cret");
  });

  it("offers Resume all only while an index is paused", async () => {
    renderPage();
    await screen.findByRole("heading", { name: "Mai Memory" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Pause all 1 index" })).toBeTruthy());
    expect(screen.queryByRole("button", { name: /^Resume all/ })).toBeNull();
  });

  it("offers Resume all, and no Pause all target, when the index is paused", async () => {
    state.paused = true;
    renderPage();
    await screen.findByRole("button", { name: "Resume all 1 index" });
    expect((screen.getByRole("button", { name: "Pause all" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says Fold Community is not connected when the instance has none", async () => {
    state.status = { configured: false };
    state.configured = false;
    renderPage();
    await screen.findByText("Fold Community is not connected");
  });
});
