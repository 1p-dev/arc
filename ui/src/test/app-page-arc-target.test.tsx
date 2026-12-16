import { render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";

/**
 * Live arc opened bare asks the runtime which arc the selected project opens on (`arc.target`, D-1127), through the
 * real page, hook and session. A pretend project opens on its own arc and never reads the journal for the arc that
 * wrote last, which may be the real one; any other project does as before; an answer the page cannot read opens
 * nothing; and a page opened from a chat asks nothing.
 */

const ID = "7".repeat(32);
const SESSION = { credential: "appcred_" + "c".repeat(32), instanceId: ID, src: `/__files__/app_${ID}/`, expiresAt: Date.now() + 15 * 60_000 };
const TEST_PROJECT = "8d8dba04-3d86-4c85-82cd-c29f776b8f51";
const REAL_PROJECT = "00000000-0000-4000-8000-000000000002";

const gw = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn(() => () => {}), status: "connected", socketUrl: "wss://arc.example.com/ws" }));
const project = vi.hoisted(() => ({ value: { ready: true, scopeProjectId: "x" as string | undefined, lastProjectId: "x" } }));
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
vi.mock("@/components/apps/AppFrame", () => ({
  AppFrame: ({ onPort }: { onPort: (port: unknown) => void }) => {
    useEffect(() => onPort(app.port), [onPort]);
    return <div data-testid="app-frame" />;
  },
}));

import AppPage from "@/pages/AppPage";

const res = (payload: unknown, ok = true): ResponseFrame => ({ type: "res", id: "1", ok, payload }) as ResponseFrame;
const settle = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};
const callsOf = (method: string) => gw.request.mock.calls.filter(([name]) => name === method);
const mintedIn = () => callsOf("apps.session.mint").map(([, params]) => (params as { projectId: string }).projectId);

/** Which project each chat is filed in, as the session catalogue answers. */
const FILED: Record<string, string> = {
  "agent:main:aa:test-launcher": TEST_PROJECT,
  "agent:main:aa:real-newest": REAL_PROJECT,
  "agent:main:aa:real-explicit": REAL_PROJECT,
};

let target: () => ResponseFrame | Promise<ResponseFrame>;

const page = (path = "/apps/arc/arc-live") => (
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/apps/arc/:name" element={<AppPage />} />
    </Routes>
  </MemoryRouter>
);

beforeEach(() => {
  project.value = { ready: true, scopeProjectId: TEST_PROJECT, lastProjectId: TEST_PROJECT };
  app.port.sent.length = 0;
  app.socket.request.mockClear();
  target = () => res({ ok: true, pretend: true, chat: "agent:main:aa:test-launcher" });
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "apps.get") return res({ ok: true, app: { ok: true, manifest: { title: "Live arc", description: "", places: ["page"] } } });
    if (method === "apps.session.mint") return res(SESSION);
    if (method === "arc.target") return target();
    if (method === "journal.query") return res({ entries: [{ arc: "agent:main:aa:real-newest" }] });
    if (method === "session_index.get") {
      const key = String((params as { sessionKey?: string; key?: string }).sessionKey ?? (params as { key?: string }).key);
      return res({ session: { sessionKey: key, projectId: FILED[key] ?? REAL_PROJECT } });
    }
    return res({ ok: true });
  });
});

describe("Live arc opened bare from a pretend project", () => {
  it("asks for the selected project's arc, opens in that project, and never reads the journal for the newest arc", async () => {
    render(page());
    await screen.findByTestId("app-frame");
    await settle();
    expect(callsOf("arc.target")).toEqual([["arc.target", { projectId: TEST_PROJECT }]]);
    expect(mintedIn()).toEqual([TEST_PROJECT]);
    expect(callsOf("journal.query")).toEqual([]);
  });

  it("opens in the pretend project when it has no chat yet, still without the newest arc", async () => {
    target = () => res({ ok: true, pretend: true, chat: null });
    render(page());
    await screen.findByTestId("app-frame");
    await settle();
    expect(mintedIn()).toEqual([TEST_PROJECT]);
    expect(callsOf("journal.query")).toEqual([]);
  });
});

describe("Live arc opened bare from any other project", () => {
  it("opens as if from the chat of the arc the runtime names, in that arc's project, and never reads the journal itself", async () => {
    project.value = { ready: true, scopeProjectId: REAL_PROJECT, lastProjectId: REAL_PROJECT };
    target = () => res({ ok: true, pretend: false, chat: "agent:main:aa:real-newest", notSetUp: false });
    render(page());
    await screen.findByTestId("app-frame");
    await settle();
    expect(callsOf("arc.target")).toEqual([["arc.target", { projectId: REAL_PROJECT }]]);
    expect(callsOf("journal.query")).toEqual([]);
    expect(mintedIn()).toEqual([REAL_PROJECT]);
  });

  it("opens in the selected project with no chat when the runtime names none", async () => {
    target = () => res({ ok: true, pretend: false, chat: null, notSetUp: false });
    render(page());
    await screen.findByTestId("app-frame");
    await settle();
    expect(callsOf("journal.query")).toEqual([]);
    expect(mintedIn()).toEqual([TEST_PROJECT]);
  });
});

describe("an answer the page cannot use opens nothing, never the real arc", () => {
  it.each([
    ["a refusal", () => res({ error: "no" }, false)],
    ["a reply with no flag", () => res({ ok: true })],
    ["a flag that is not a boolean", () => res({ ok: true, pretend: "yes", chat: "agent:main:aa:test-launcher" })],
    ["a failed request", () => Promise.reject(new Error("socket closed"))],
  ])("%s", async (_name, answer) => {
    target = answer as typeof target;
    render(page());
    expect(await screen.findByRole("status")).toHaveTextContent("could not tell which arc to open");
    await settle();
    expect(screen.queryByTestId("app-frame")).toBeNull();
    expect(callsOf("journal.query")).toEqual([]);
    expect(callsOf("apps.session.mint")).toEqual([]);
  });
});

describe("a pretend setting dropped at boot", () => {
  it("says so and why, opens nothing, and never falls back to the arc that wrote last", async () => {
    target = () => res({ ok: true, pretend: false, chat: null, notSetUp: true });
    render(page());
    expect(await screen.findByRole("status")).toHaveTextContent("settings could not be read (see the gateway log)");
    expect(screen.getByRole("status")).toHaveTextContent("open Live arc from one of its chats");
    await settle();
    expect(screen.queryByTestId("app-frame")).toBeNull();
    expect(callsOf("journal.query")).toEqual([]);
    expect(callsOf("apps.session.mint")).toEqual([]);
  });
});

describe("Live arc opened from a chat", () => {
  it("opens in that chat's project and asks the runtime nothing", async () => {
    render(page("/apps/arc/arc-live?chat=agent%3Amain%3Aaa%3Areal-explicit"));
    await screen.findByTestId("app-frame");
    await settle();
    expect(callsOf("arc.target")).toEqual([]);
    expect(callsOf("journal.query")).toEqual([]);
    expect(mintedIn()).toEqual([REAL_PROJECT]);
  });
});
