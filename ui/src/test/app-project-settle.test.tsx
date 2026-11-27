import { render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";

/**
 * Review of #195 at f4d6f83b90: with no chat, an app opens in the selected project, and the selection resolves a beat
 * after the first render. The app is minted once, in the project that settled, and a later change of the sidebar's
 * project does not mint it again: the frame is never reloaded under the person's hand.
 */

const ID = "8".repeat(32);
const SESSION = { credential: "appcred_" + "c".repeat(32), instanceId: ID, src: `/__files__/app_${ID}/`, expiresAt: Date.now() + 15 * 60_000 };

const gw = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn(() => () => {}), socketUrl: "wss://arc.example.com/ws" }));
const project = vi.hoisted(() => ({ value: { ready: false, scopeProjectId: undefined as string | undefined, lastProjectId: "P" } }));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gw,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => project.value,
}));
vi.mock("next-themes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-themes")>()),
  useTheme: () => ({ resolvedTheme: "light" }),
}));
vi.mock("@/site-assist/SiteAssistContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/site-assist/SiteAssistContext")>()),
  useAssistDefinition: () => {},
}));
vi.mock("@/components/apps/app-socket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/apps/app-socket")>()),
  openAppSocket: () => ({ status: "connected", request: vi.fn(async () => ({ type: "res", id: "1", ok: true, payload: {} })), close: () => {} }),
}));
vi.mock("@/components/apps/AppFrame", () => ({
  AppFrame: ({ onPort }: { onPort: (port: unknown) => void }) => {
    useEffect(() => onPort({ postMessage: () => {}, onmessage: null, close: () => {} }), [onPort]);
    return <div data-testid="app-frame" />;
  },
}));

import AppPage from "@/pages/AppPage";

const res = (payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok: true, payload }) as ResponseFrame;
const mints = () => gw.request.mock.calls.filter(([method]) => method === "apps.session.mint").map(([, params]) => params);
const settle = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};

const tree = () => (
  <MemoryRouter initialEntries={["/apps/arc/arc-live"]}>
    <Routes>
      <Route path="/apps/arc/:name" element={<AppPage />} />
    </Routes>
  </MemoryRouter>
);

beforeEach(() => {
  project.value = { ready: false, scopeProjectId: undefined, lastProjectId: "P" };
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string) => {
    if (method === "apps.get") return res({ ok: true, app: { ok: true, manifest: { title: "Live arc", description: "", places: ["page"] } } });
    if (method === "apps.session.mint") return res(SESSION);
    // Live arc opened bare asks which arc the project opens on (`arc.target`, #505): a real project with no arc chat.
    if (method === "arc.target") return res({ ok: true, pretend: false });
    return res({ ok: true });
  });
});

describe("an app opened with no chat", () => {
  it("mints once, in the project that settled, when the selection resolves after the first render", async () => {
    const view = render(tree());
    await settle();
    expect(mints()).toEqual([]);
    project.value = { ready: true, scopeProjectId: "Q", lastProjectId: "Q" };
    view.rerender(tree());
    await screen.findByTestId("app-frame");
    await settle();
    expect(mints()).toEqual([{ source: "arc", name: "arc-live", projectId: "Q" }]);
  });

  it("is not minted again when the person changes the sidebar's project afterwards", async () => {
    project.value = { ready: true, scopeProjectId: "Q", lastProjectId: "Q" };
    const view = render(tree());
    await screen.findByTestId("app-frame");
    project.value = { ready: true, scopeProjectId: "R", lastProjectId: "R" };
    view.rerender(tree());
    await settle();
    expect(mints()).toEqual([{ source: "arc", name: "arc-live", projectId: "Q" }]);
    expect(screen.getByTestId("app-frame")).toBeInTheDocument();
  });

  it("opens in the project they last had selected when they look at all of them", async () => {
    project.value = { ready: true, scopeProjectId: undefined, lastProjectId: "P" };
    render(tree());
    await screen.findByTestId("app-frame");
    expect(mints()).toEqual([{ source: "arc", name: "arc-live", projectId: "P" }]);
  });
});
