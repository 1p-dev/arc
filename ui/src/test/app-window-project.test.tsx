import { render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";

/**
 * Review of #195 at f4d6f83b90, the pop-out's project. An app says what it shows (`{ t: "view", query }`), and the
 * window it pops out to must still be minted for the project of the chat the tab sat beside, which only the host
 * knows: never for the project of a chat the app's own view names, and never for the Default Project because a read
 * found nothing.
 */

const ID = "9".repeat(32);
const SESSION = { credential: "appcred_" + "d".repeat(32), instanceId: ID, src: `/__files__/app_${ID}/`, expiresAt: Date.now() + 15 * 60_000 };
const A = "proj-a";

const gw = vi.hoisted(() => ({
  status: "connected",
  rows: {} as Record<string, { projectId?: string } | null>,
  fail: false,
  request: vi.fn(),
  on: vi.fn(() => () => {}),
  socketUrl: "wss://arc.example.com/ws",
}));
const frame = vi.hoisted(() => ({ src: "" }));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gw,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  // The person has another project selected: the window must not follow it.
  useProject: () => ({ ready: true, scopeProjectId: "proj-selected", lastProjectId: "proj-selected" }),
}));
vi.mock("next-themes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-themes")>()),
  useTheme: () => ({ resolvedTheme: "light" }),
}));
vi.mock("@/components/apps/app-socket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/apps/app-socket")>()),
  openAppSocket: () => ({ status: "connected", request: vi.fn(async () => ({ type: "res", id: "1", ok: true, payload: {} })), close: () => {} }),
}));
vi.mock("@/components/apps/AppFrame", () => ({
  AppFrame: ({ src, onPort }: { src: string; onPort: (port: unknown) => void }) => {
    useEffect(() => onPort({ postMessage: () => {}, onmessage: null, close: () => {} }), [onPort]);
    frame.src = src;
    return <div data-testid="app-frame" data-src={src} />;
  },
}));

import AppWindowPage from "@/pages/AppWindowPage";
import { arcAppWindowHref } from "@/lib/app-routes";

const res = (payload: unknown, ok = true): ResponseFrame => ({ type: "res", id: "1", ok, payload }) as ResponseFrame;
const mints = () => gw.request.mock.calls.filter(([method]) => method === "apps.session.mint").map(([, params]) => params);
const settle = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};

function openWindow(href: string) {
  render(
    <MemoryRouter initialEntries={[href]}>
      <Routes>
        <Route path="/apps/window/arc/:name" element={<AppWindowPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

/** A chat of its own for each test: the page's catalogue cache keeps a row for a few seconds, per key. */
let counter = 0;
let HOST = "";

beforeEach(() => {
  counter += 1;
  HOST = `agent:main:host-${counter}`;
  gw.fail = false;
  gw.rows = { [HOST]: { projectId: A }, "agent:main:other": { projectId: "proj-b" } };
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string, params: { sessionKey?: string }) => {
    if (method === "apps.get") return res({ ok: true, app: { ok: true, manifest: { title: "Live arc", description: "", places: ["window"] } } });
    if (method === "apps.session.mint") return res(SESSION);
    if (method === "session_index.get") {
      if (gw.fail) return res({ message: "down" }, false);
      return res({ session: gw.rows[params.sessionKey ?? ""] ? { sessionKey: params.sessionKey, ...gw.rows[params.sessionKey ?? ""] } : null });
    }
    return res({ ok: true });
  });
});

afterEach(() => {
  delete document.documentElement.dataset.appWindow;
});

describe("the window a tab pops out to", () => {
  it("is minted for the project of the chat the tab sat beside, not the project of the chat the app's view names", async () => {
    // The app, in a tab of project A, said it shows another project's chat; the host's own chat rides outside the view.
    const href = arcAppWindowHref("arc-live", "chat=agent:main:other&tab=organization", HOST);
    expect(href).not.toBeNull();
    openWindow(href!);
    await screen.findByTestId("app-frame");
    expect(mints()).toEqual([{ source: "arc", name: "arc-live", projectId: A }]);
    // The app gets its own view back, and nothing of the host's.
    expect(frame.src).toBe(`${SESSION.src}?chat=agent%3Amain%3Aother&tab=organization`);
  });

  it("mints for A when the app's view names a chat that has no row, and never for the Default Project", async () => {
    openWindow(arcAppWindowHref("arc-live", "chat=agent:x:nope", HOST)!);
    await screen.findByTestId("app-frame");
    expect(mints()).toEqual([{ source: "arc", name: "arc-live", projectId: A }]);
  });

  it("mints nothing when the host's chat has no row to read, and says so", async () => {
    gw.rows = {};
    openWindow(arcAppWindowHref("arc-live", "chat=agent:main:main", HOST)!);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await settle();
    expect(mints()).toEqual([]);
    expect(screen.queryByTestId("app-frame")).toBeNull();
  });

  it("mints nothing when the read of the host's chat fails", async () => {
    gw.fail = true;
    openWindow(arcAppWindowHref("arc-live", "", HOST)!);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await settle();
    expect(mints()).toEqual([]);
  });

  it("ignores a lower-case chat in the address for the project: only the host's own parameter decides", async () => {
    // A hand-built or bookmarked address with no host chat: the person's selected project, never the app's chat.
    openWindow("/apps/window/arc/arc-live?chat=agent:main:other");
    await screen.findByTestId("app-frame");
    expect(mints()).toEqual([{ source: "arc", name: "arc-live", projectId: "proj-selected" }]);
    await waitFor(() => expect(gw.request.mock.calls.map(([method]) => method)).not.toContain("session_index.get"));
  });
});
