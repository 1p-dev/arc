import { act, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "@/gateway/requestError";
import type { ResponseFrame } from "@/gateway/types";
import type { AppSocketOptions } from "@/components/apps/app-socket";

/**
 * The Arc lead, 26 Nov 2026, after #385's live check on mai: back online after a restart, the app waited 29 s more,
 * "Reconnecting…" up, for its next once-a-minute try. Through the real page, hook and host: once the page's own
 * connection is back, an app waiting to reconnect mints its new session at once, under the same frame.
 */

const gw = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn(() => () => {}), status: "connected", socketUrl: "wss://arc.example.com/ws" }));
const page = vi.hoisted(() => ({ status: "connected" as string }));
const sockets = vi.hoisted(() => ({ opened: [] as Array<{ options: unknown; status: string }> }));
const frame = vi.hoisted(() => ({ mounts: 0, port: { sent: [] as unknown[], onmessage: null as unknown, postMessage: (m: unknown) => void frame.port.sent.push(m), close: () => {} } }));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gw,
  useGatewayStatus: () => ({ status: page.status, error: null }),
}));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => ({ ready: true, scopeProjectId: "P", lastProjectId: "P" }),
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
  openAppSocket: (options: unknown) => {
    const entry = { options, status: "connecting" };
    sockets.opened.push(entry);
    return {
      get status() {
        return entry.status;
      },
      request: vi.fn(async () => ({ type: "res", id: "1", ok: true, payload: {} })),
      close: () => {},
    };
  },
}));
vi.mock("@/components/apps/AppFrame", () => ({
  AppFrame: ({ onPort }: { onPort: (port: unknown) => void }) => {
    useEffect(() => {
      frame.mounts += 1;
      onPort(frame.port);
      // Mounted once: a later onPort is the same frame.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="app-frame" />;
  },
}));

import AppPage from "@/pages/AppPage";

const res = (payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok: true, payload }) as ResponseFrame;
const settle = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};
let n = 0;
const session = () => {
  n += 1;
  const id = String(n).repeat(32).slice(0, 32);
  return { ok: true, credential: `appcred_${"c".repeat(31)}${n}`, instanceId: id, src: `/__files__/app_${id}/`, expiresAt: Date.now() + 15 * 60_000 }; // A stand-in, not a secret: secret-scan-ok
};
const mints = () => gw.request.mock.calls.filter(([method]) => method === "apps.session.mint").length;
const statusOf = (i: number) => sockets.opened[i].options as AppSocketOptions;
const tree = () => (
  <MemoryRouter initialEntries={["/apps/arc/arc-live?chat=agent%3Aarc-coder%3Aaa%3A1"]}>
    <Routes>
      <Route path="/apps/arc/:name" element={<AppPage />} />
    </Routes>
  </MemoryRouter>
);

let pageUp = true;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  page.status = "connected";
  pageUp = true;
  sockets.opened.length = 0;
  frame.mounts = 0;
  frame.port.sent.length = 0;
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string) => {
    if (method === "apps.get") return res({ ok: true, app: { ok: true, manifest: { title: "Live arc", description: "", places: ["page"] } } });
    if (method === "apps.session.mint") {
      if (!pageUp) throw new GatewayRequestError("Not connected", "not_connected");
      return res(session());
    }
    if (method === "session_index.get") return res({ session: { sessionKey: "agent:arc-coder:aa:1", projectId: "P" } });
    return res({ ok: true });
  });
});
afterEach(() => vi.useRealTimers());

describe("an app waiting to reconnect, when the page's own connection comes back", () => {
  it("mints its new session at once, under the same frame, not at its next once-a-minute try", async () => {
    const view = render(tree());
    await act(settle);
    expect([mints(), sockets.opened.length, frame.mounts]).toEqual([1, 1, 1]);
    act(() => statusOf(0).onStatus("connected", { final: false }));

    // A roll: the page's own connection goes, and the app's connection ends for good.
    pageUp = false;
    page.status = "disconnected";
    view.rerender(tree());
    act(() => statusOf(0).onStatus("disconnected", { final: true, reason: "app session ended" }));
    for (const ms of [0, 5_000, 15_000, 10_000]) {
      await act(async () => {
        vi.advanceTimersByTime(ms);
        await settle();
      });
    }
    // Three quick tries got no answer: "Reconnecting…" over the frame, the next try a minute away.
    expect(mints()).toBe(4);
    expect(screen.getByRole("status").textContent).toBe("Reconnecting…");

    // The page's own connection is back, 10 s into that minute: the app tries at once.
    pageUp = true;
    page.status = "connected";
    view.rerender(tree());
    await act(settle);
    expect([mints(), sockets.opened.length]).toEqual([5, 2]);
    act(() => statusOf(1).onStatus("connected", { final: false }));
    expect([screen.queryByRole("status"), frame.mounts]).toEqual([null, 1]);
  });
});
