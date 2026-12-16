import { render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";

/**
 * Frank's page context (24 Nov 2026), through the real hook, host and relay: the frame is told the context when it
 * opens, a project switch is told to the gateway and then to the frame without opening the app again, and the next
 * request on the app's connection carries the new project.
 */

const ID = "7".repeat(32);
const SESSION = { credential: "appcred_" + "c".repeat(32), instanceId: ID, src: `/__files__/app_${ID}/`, expiresAt: Date.now() + 15 * 60_000 };

const gw = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn(() => () => {}), status: "connected", socketUrl: "wss://arc.example.com/ws" }));
const project = vi.hoisted(() => ({ value: { ready: true, scopeProjectId: "P" as string | undefined, lastProjectId: "P" } }));
const theme = vi.hoisted(() => ({ value: "light" }));
const app = vi.hoisted(() => ({
  socket: { status: "connected", request: vi.fn(async () => ({ type: "res", id: "1", ok: true, payload: {} })), close: () => {} },
  port: { sent: [] as unknown[], onmessage: null as null | ((event: { data: unknown }) => void), postMessage: (m: unknown) => void app.port.sent.push(m), close: () => {} },
}));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gw,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => project.value,
}));
vi.mock("@/contexts/OperatorIdentityContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/OperatorIdentityContext")>()),
  useOperatorIdentity: () => ({ contactId: "contact-1", displayName: "Frank", initials: "F" }),
}));
vi.mock("next-themes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-themes")>()),
  useTheme: () => ({ resolvedTheme: theme.value }),
}));
vi.mock("@/site-assist/SiteAssistContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/site-assist/SiteAssistContext")>()),
  useAssistDefinition: () => {},
}));
vi.mock("@/components/apps/app-socket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/apps/app-socket")>()),
  openAppSocket: () => app.socket,
}));
vi.mock("@/components/apps/AppFrame", () => ({
  AppFrame: ({ onPort }: { onPort: (port: unknown) => void }) => {
    useEffect(() => onPort(app.port), [onPort]);
    return <div data-testid="app-frame" />;
  },
}));

import AppPage from "@/pages/AppPage";

const res = (payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok: true, payload }) as ResponseFrame;
const settle = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};
const contexts = () => app.port.sent.filter((m) => (m as { t: string }).t === "context").map((m) => (m as { context: unknown }).context);
const mints = () => gw.request.mock.calls.filter(([method]) => method === "apps.session.mint");

const tree = () => (
  <MemoryRouter initialEntries={["/apps/arc/arc-live?chat=agent%3Aarc-coder%3Aaa%3A1"]}>
    <Routes>
      <Route path="/apps/arc/:name" element={<AppPage />} />
    </Routes>
  </MemoryRouter>
);

beforeEach(() => {
  project.value = { ready: true, scopeProjectId: "P", lastProjectId: "P" };
  theme.value = "light";
  app.port.sent.length = 0;
  app.socket.request.mockClear();
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string) => {
    if (method === "apps.get") return res({ ok: true, app: { ok: true, manifest: { title: "Live arc", description: "", places: ["page"] } } });
    if (method === "apps.session.mint") return res(SESSION);
    if (method === "session_index.get") return res({ session: { sessionKey: "agent:arc-coder:aa:1", projectId: "P" } });
    return res({ ok: true });
  });
});

describe("an app's page context, through the real host", () => {
  it("arrives when the frame opens: the project, the chat and its agent, the person, the theme and the language", async () => {
    render(tree());
    await screen.findByTestId("app-frame");
    await settle();
    expect(contexts()).toEqual([
      {
        projectId: "P",
        projectName: null,
        allProjects: false,
        agentId: "arc-coder",
        sessionKey: "agent:arc-coder:aa:1",
        person: { id: "contact-1", name: "Frank" },
        theme: "light",
        locale: navigator.languages?.[0] || navigator.language || "en",
      },
    ]);
  });

  it("follows a project switch without opening the app again: the gateway is told, then the frame, then the next request is stamped", async () => {
    const view = render(tree());
    await screen.findByTestId("app-frame");
    await settle();
    project.value = { ready: true, scopeProjectId: "Q", lastProjectId: "Q" };
    view.rerender(tree());
    await settle();
    expect(app.socket.request.mock.calls).toEqual([["apps.session.context", {}, "Q"]]);
    expect(contexts().map((c) => (c as { projectId: string }).projectId)).toEqual(["P", "Q"]);
    expect(mints()).toHaveLength(1);
    app.port.onmessage?.({ data: { t: "req", id: "1", method: "arc.tree", params: { sessionKey: "agent:arc-coder:aa:1" } } });
    await settle();
    expect(app.socket.request.mock.calls.at(-1)).toEqual(["arc.tree", { sessionKey: "agent:arc-coder:aa:1" }, "Q"]);
  });

  it("tells the frame a change of theme as a context too, and the project it holds is not touched", async () => {
    const view = render(tree());
    await screen.findByTestId("app-frame");
    await settle();
    theme.value = "dark";
    view.rerender(tree());
    await settle();
    expect(contexts().map((c) => (c as { theme: string }).theme)).toEqual(["light", "dark"]);
    expect(app.port.sent.filter((m) => (m as { t: string }).t === "theme")).toEqual([
      { t: "theme", mode: "light" },
      { t: "theme", mode: "dark" },
    ]);
    expect(app.socket.request).not.toHaveBeenCalled();
  });

  it("does not take a picker that was not ready when the app opened for a switch", async () => {
    project.value = { ready: false, scopeProjectId: undefined, lastProjectId: "P" };
    const view = render(tree());
    await screen.findByTestId("app-frame");
    await settle();
    project.value = { ready: true, scopeProjectId: "Q", lastProjectId: "Q" };
    view.rerender(tree());
    await settle();
    // The app was opened in its chat's project (P); the picker settling on Q is not the person switching.
    expect(contexts().map((c) => (c as { projectId: string }).projectId)).toEqual(["P"]);
    expect(app.socket.request).not.toHaveBeenCalled();
  });
});
