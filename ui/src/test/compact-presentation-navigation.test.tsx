/** @vitest-environment jsdom */

// A Sidekick chat window is one document that rewrites its own URL as you use it:
// `/chat/main` canonicalises to `/chat`, and the first message moves it to
// `/chat/agent/<id>/aa/<uuid>`. Neither is a navigation -- the window is still
// the same window, on the same conversation -- so the compact presentation has
// to survive both, in the running document AND in the address it leaves behind
// (private-repo/1p/plans/sidekick/sections/04-native-integration.md; the gateway reads the same flag off the
// document request in runtime/src/gateway/control-ui-routing.ts).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PresentationProvider, usePresentation } from "@/contexts/PresentationContext";
import { withPresentationSearch } from "@/lib/presentation";

const state = vi.hoisted(() => ({
  request: vi.fn((_method: string, _params?: Record<string, unknown>) => Promise.resolve({})),
  status: "connected" as string,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request }),
  useGatewayStatus: () => ({ status: state.status }),
}));

const { useSurfacePresence } = await import("@/hooks/useSurfacePresence");

type Params = Record<string, unknown>;

function presenceCalls(): Params[] {
  return state.request.mock.calls
    .filter((call) => call[0] === "surface.presence")
    .map((call) => (call[1] ?? {}) as Params);
}

// The presence registry is module-level and outlives an unmount, so every case
// needs a session key nothing else in the file has used.
let seq = 0;
const nextKey = () => `agent:main:aa:nav-${(seq += 1)}`;

const SIDEKICK_QUERY =
  "?presentation=compact&surface=sidekick-desktop&os=Windows&osVersion=11&device=WORKSTATION-1";

/** The chat page as a Sidekick window sees it: it reports the window's surface
 *  through surface presence (AgentRuntimeProvider's rule -- a compact window's
 *  own surface replaces the DEFAULT webchat viewer) and rewrites its URL the
 *  three ways Index.tsx does. */
function SidekickWindow({ sessionKey }: { sessionKey: string }) {
  const presentation = usePresentation();
  const navigate = useNavigate();
  const location = useLocation();
  const sidekickSurface = presentation.compact ? presentation.surface : null;
  const surface = sidekickSurface ?? "webchat";
  useSurfacePresence(sessionKey, surface, surface === sidekickSurface ? presentation.env : null);
  return (
    <>
      <pre data-testid="presentation">{JSON.stringify(presentation)}</pre>
      <pre data-testid="url">{`${location.pathname}${location.search}`}</pre>
      <button
        type="button"
        onClick={() =>
          navigate(withPresentationSearch("/chat", location.search), { replace: true })
        }
      >
        canonicalise
      </button>
      <button
        type="button"
        onClick={() =>
          navigate(
            withPresentationSearch(`/chat/${sessionKey.replaceAll(":", "/")}`, location.search),
            { replace: true },
          )
        }
      >
        start chat
      </button>
      <button type="button" onClick={() => navigate("/chat", { replace: true })}>
        drop the query
      </button>
    </>
  );
}

function renderWindow(entry: string, sessionKey: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <PresentationProvider>
        <Routes>
          <Route path="/chat/*" element={<SidekickWindow sessionKey={sessionKey} />} />
        </Routes>
      </PresentationProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.request.mockClear();
  state.status = "connected";
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const SIDEKICK_PRESENTATION = {
  compact: true,
  sidebar: false,
  viewer: false,
  desktop: false,
  surface: "sidekick-desktop",
  env: { os: "Windows", osVersion: "11", device: "WORKSTATION-1" },
};

describe("a compact window's own URL rewrites", () => {
  it("keeps the presentation, and the address, through the canonicalising move", () => {
    // `/chat/main` -> `/chat`: the default agent's window used to land on the
    // full app shell here, one render after opening.
    const { getByTestId, getByText } = renderWindow(`/chat/main${SIDEKICK_QUERY}`, nextKey());
    expect(JSON.parse(getByTestId("presentation").textContent ?? "{}")).toEqual(SIDEKICK_PRESENTATION);

    fireEvent.click(getByText("canonicalise"));

    expect(JSON.parse(getByTestId("presentation").textContent ?? "{}")).toEqual(SIDEKICK_PRESENTATION);
    expect(getByTestId("url").textContent).toBe(
      "/chat?presentation=compact&surface=sidekick-desktop&os=Windows&osVersion=11&device=WORKSTATION-1",
    );
  });

  it("keeps them through the first message's move to the session path", () => {
    const sessionKey = nextKey();
    const { getByTestId, getByText } = renderWindow(`/chat/main${SIDEKICK_QUERY}`, sessionKey);

    fireEvent.click(getByText("canonicalise"));
    fireEvent.click(getByText("start chat"));

    expect(JSON.parse(getByTestId("presentation").textContent ?? "{}")).toEqual(SIDEKICK_PRESENTATION);
    expect(getByTestId("url").textContent).toBe(
      `/chat/${sessionKey.replaceAll(":", "/")}` +
        "?presentation=compact&surface=sidekick-desktop&os=Windows&osVersion=11&device=WORKSTATION-1",
    );
  });

  it("holds the presentation even when a navigation does drop the parameters", () => {
    // The document decides its presentation once. Carrying the parameters is
    // what a RELOAD or a copied link needs; the live window must not depend on
    // any single navigation remembering to do it.
    const { getByTestId, getByText } = renderWindow(`/chat/main${SIDEKICK_QUERY}`, nextKey());

    fireEvent.click(getByText("drop the query"));
    act(() => {
      vi.advanceTimersByTime(2_000);
    });

    expect(getByTestId("url").textContent).toBe("/chat");
    expect(JSON.parse(getByTestId("presentation").textContent ?? "{}")).toEqual(SIDEKICK_PRESENTATION);
    // And the viewer never blinked: no detach, no second attach as webchat.
    expect(presenceCalls().map((call) => [call.surface, call.event])).toEqual([
      ["sidekick-desktop", "attach"],
    ]);
  });

  it("attaches the window's surface once and never detaches it on a path change", () => {
    // The symptom: the rail logged "Surface detached: sidekick-desktop" on the
    // first message and the window reverted to a plain webchat viewer.
    const sessionKey = nextKey();
    const { getByText } = renderWindow(`/chat/main${SIDEKICK_QUERY}`, sessionKey);
    expect(presenceCalls()).toEqual([
      {
        sessionKey,
        surface: "sidekick-desktop",
        instanceId: expect.any(String),
        event: "attach",
        env: { os: "Windows", osVersion: "11", device: "WORKSTATION-1" },
      },
    ]);

    fireEvent.click(getByText("canonicalise"));
    fireEvent.click(getByText("start chat"));
    // A detach is held for a beat before it is sent, so let that beat pass.
    act(() => {
      vi.advanceTimersByTime(2_000);
    });

    expect(presenceCalls()).toHaveLength(1);
    expect(presenceCalls().map((call) => call.event)).toEqual(["attach"]);
  });

  it("leaves an ordinary /chat visit alone", () => {
    const sessionKey = nextKey();
    const { getByTestId, getByText } = renderWindow("/chat", sessionKey);
    expect(JSON.parse(getByTestId("presentation").textContent ?? "{}")).toEqual({
      compact: false,
      sidebar: false,
      viewer: false,
      desktop: false,
      surface: null,
      env: null,
    });
    expect(presenceCalls()).toEqual([
      { sessionKey, surface: "webchat", instanceId: expect.any(String), event: "attach" },
    ]);

    fireEvent.click(getByText("canonicalise"));
    fireEvent.click(getByText("start chat"));
    act(() => {
      vi.advanceTimersByTime(2_000);
    });

    // No flag anywhere: nothing is added to the URL, and the viewer is still
    // the ordinary webchat one.
    expect(getByTestId("url").textContent).toBe(`/chat/${sessionKey.replaceAll(":", "/")}`);
    expect(presenceCalls()).toHaveLength(1);
  });
});

/** The window above mirrors what `ui/src/pages/Index.tsx` does, because the
 *  page itself needs half the app's providers to render. This is the wiring
 *  guard for the real thing: the chat page must never rebuild its own URL
 *  without carrying the presentation, which is exactly how the bug arrived. */
describe("Index.tsx's own chat-route rewrites", () => {
  // Through a variable: Vite rewrites a literal `new URL("...",
  // import.meta.url)` into an asset URL, which is not a path on disk.
  const relative = "../pages/Index.tsx";
  const source = readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

  it("builds every one of them through withPresentationSearch", () => {
    expect(source).toContain('import { withPresentationSearch } from "@/lib/presentation";');
    // The canonicalising move, in either spelling.
    expect(source).not.toMatch(/navigate\(\s*["'`]\/chat["'`]\s*,/);
    // The canonicalising move, the invalid-agent fallback, the first message's
    // move to the session path, the flow-edit key, the agent deep link, and the
    // reset to a blank chat -- which the side panel rebases onto its own route
    // rather than letting it navigate the web view off the panel.
    expect(source.match(/withPresentationSearch\(/g) ?? []).toHaveLength(6);
  });
});
