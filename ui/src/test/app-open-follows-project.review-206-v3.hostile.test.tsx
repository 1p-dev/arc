import { render, screen } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";

/**
 * Review of #206 at abda9dc33b (T-e88024a710e7). The gateway holds an app to the project the person switched to (the
 * host stamps it), but the page's check of what the app may open still uses the project the app was opened in
 * (`useAppSession.ts`, `pageOpenCheck(uiRequest, projectId)`). After a switch from P to Q the app can still steer the
 * person into P's chats (with a draft prefilled), and cannot open Q's. Both cases fail at that head.
 */

const ID = "7".repeat(32);
const SESSION = { credential: "appcred_" + "c".repeat(32), instanceId: ID, src: `/__files__/app_${ID}/`, expiresAt: Date.now() + 15 * 60_000 };
const P_CHAT = "agent:arc-coder:aa:1";
const Q_CHAT = "agent:arc-coder:qq:1";

const gw = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn(() => () => {}), status: "connected", socketUrl: "wss://arc.example.com/ws" }));
const project = vi.hoisted(() => ({ value: { ready: true, scopeProjectId: "P" as string | undefined, lastProjectId: "P" } }));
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
  useTheme: () => ({ resolvedTheme: "light" }),
}));
vi.mock("@/site-assist/SiteAssistContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/site-assist/SiteAssistContext")>()),
  useAssistDefinition: () => {},
}));
vi.mock("@/components/apps/app-socket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/apps/app-socket")>()),
  openAppSocket: () => app.socket,
}));
// The real guard counts only trusted events, which jsdom never makes (app-frame-guard.test.ts tests it): here the
// person's press is in the app while its frame has the page's focus.
vi.mock("@/components/apps/app-frame-guard", () => ({
  createAppFrameGuard: () => {
    let frame: HTMLIFrameElement | null = null;
    return {
      attach: (next: HTMLIFrameElement | null) => {
        frame = next;
      },
      pressedIn: () => frame !== null && document.activeElement === frame,
      hidden: () => false,
      show: () => {},
      dispose: () => {},
    };
  },
}));
vi.mock("@/components/apps/AppFrame", () => ({
  AppFrame: ({ onPort, onElement }: { onPort: (port: unknown) => void; onElement?: (element: HTMLIFrameElement | null) => void }) => {
    const own = useRef<HTMLIFrameElement | null>(null);
    useEffect(() => onPort(app.port), [onPort]);
    // The person's press is in this app: its frame has the page's focus (an open is taken only then), once, on mount.
    useEffect(() => {
      onElement?.(own.current);
      own.current?.focus();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <iframe ref={own} data-testid="app-frame" tabIndex={0} />;
  },
}));

import AppPage from "@/pages/AppPage";

const res = (payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok: true, payload }) as ResponseFrame;
const settle = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};

function Navigated() {
  return <div data-testid="navigated" />;
}

const tree = () => (
  <MemoryRouter initialEntries={["/apps/arc/arc-live"]}>
    <Routes>
      <Route path="/apps/arc/:name" element={<AppPage />} />
      <Route path="*" element={<Navigated />} />
    </Routes>
  </MemoryRouter>
);

beforeEach(() => {
  project.value = { ready: true, scopeProjectId: "P", lastProjectId: "P" };
  app.port.sent.length = 0;
  app.socket.request.mockClear();
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string, params: { sessionKey?: string }) => {
    if (method === "apps.get") return res({ ok: true, app: { ok: true, manifest: { title: "Live arc", description: "", places: ["page"] } } });
    if (method === "apps.session.mint") return res(SESSION);
    if (method === "session_index.get") {
      const key = params?.sessionKey;
      return res({ session: { sessionKey: key, projectId: key === Q_CHAT ? "Q" : "P" } });
    }
    return res({ ok: true });
  });
  // The person's hand is on the page: the opener asks for user activation.
  Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive: true } });
});

afterEach(() => {
  delete (navigator as Navigator & { userActivation?: unknown }).userActivation;
});

async function openAfterSwitch(ref: string) {
  const view = render(tree());
  await screen.findByTestId("app-frame");
  await settle();
  project.value = { ready: true, scopeProjectId: "Q", lastProjectId: "Q" };
  view.rerender(tree());
  await settle();
  // The gateway now holds the app to Q.
  expect(app.socket.request.mock.calls).toEqual([["apps.session.context", {}, "Q"]]);
  app.port.onmessage?.({ data: { t: "open", kind: "chat", ref, draft: "Approve the payroll" } });
  await settle();
}

describe("#206 review v3: what an app may open follows the project the person switched to", () => {
  it("opens a chat of its project when nothing switched (control: passes at the head)", async () => {
    render(tree());
    await screen.findByTestId("app-frame");
    await settle();
    app.port.onmessage?.({ data: { t: "open", kind: "chat", ref: P_CHAT } });
    expect(await screen.findByTestId("navigated", {}, { timeout: 1500 })).not.toBeNull();
  });

  it("does not open a chat of the project the person left", async () => {
    await openAfterSwitch(P_CHAT);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(screen.queryByTestId("navigated")).toBeNull();
  });

  it("opens a chat of the project the person is in now", async () => {
    await openAfterSwitch(Q_CHAT);
    expect(await screen.findByTestId("navigated", {}, { timeout: 1500 })).not.toBeNull();
  });
});
