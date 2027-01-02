/** @vitest-environment jsdom */

/**
 * #616. `BootstrapGate` mounted its own `<BrowserRouter>` on the not-onboarded
 * branch while `App.tsx` had already opened the app's router thirteen lines
 * above it. React Router refuses to nest, the invariant threw, the tree
 * unmounted, and a user who had just logged in and was not yet onboarded got a
 * blank screen.
 *
 * The pairing these tests hold is the one that makes this easy to get wrong
 * twice: the gate's subtree genuinely NEEDS router context, because
 * `ChatArtifactWorkspace` calls `useNavigate` — that is what 42feaffd4 added a
 * router for. So the fix cannot be "no router"; it has to be "the outer one".
 * Remove the outer router and 42feaffd4's crash returns; add an inner one back
 * and #616 returns.
 */

import { useEffect, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BootstrapGate, isBootstrapBypassPath } from "@/components/setup/BootstrapGate";
import { useBootstrapOnboarded } from "@/contexts/BootstrapOnboardedContext";
import { GatewayContext } from "@/gateway/store";

const mocks = vi.hoisted(() => ({
  sawRouterContext: false,
}));

vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

// Stands in for the real workspace and calls the hook that made 42feaffd4 add a
// router in the first place. If the gate's subtree has no router context this
// throws, which is exactly the regression the inner router was protecting
// against and which the outer router must keep covering.
vi.mock("@/components/chat-artifacts/ChatArtifactWorkspace", () => {
  function MockChatArtifactWorkspace() {
    const navigate = useNavigate();
    useEffect(() => {
      mocks.sawRouterContext = typeof navigate === "function";
    }, [navigate]);
    return <div data-testid="bootstrap-chat">bootstrap</div>;
  }
  return { default: MockChatArtifactWorkspace };
});

vi.mock("@/components/settings/ProvidersSection", () => ({
  ProvidersSection: () => <div data-testid="providers-section" />,
}));

function gatewayStub(
  onboarded: boolean,
  kickoffPayload: Record<string, unknown> = { ensured: true },
) {
  const request = vi.fn(async (method: string) => {
    if (method === "onboarding.status") return { ok: true, payload: { onboarded } };
    if (method === "onboarding.kickoff") return { ok: true, payload: kickoffPayload };
    return { ok: true, payload: {} };
  });
  return { request, on: () => () => {}, status: "connected" };
}

function renderInAppRouter(
  node: ReactNode,
  onboarded: boolean,
  options: { initialEntries?: string[]; kickoffPayload?: Record<string, unknown> } = {},
) {
  const gw = gatewayStub(onboarded, options.kickoffPayload);
  const view = render(
    <GatewayContext.Provider value={gw as never}>
      <MemoryRouter initialEntries={options.initialEntries ?? ["/"]}>{node}</MemoryRouter>
    </GatewayContext.Provider>,
  );
  return { ...view, gw };
}

beforeEach(() => {
  localStorage.clear();
  mocks.sawRouterContext = false;
});

afterEach(() => {
  cleanup();
});

describe("BootstrapGate under the app router (#616)", () => {
  it("renders the not-onboarded branch inside the app's router without throwing", async () => {
    // Before the fix this threw React Router's nested-router invariant and took
    // the whole tree down.
    renderInAppRouter(
      <BootstrapGate>
        <div data-testid="app">app</div>
      </BootstrapGate>,
      false,
    );
    expect(await screen.findByTestId("bootstrap-chat")).toBeInTheDocument();
    // The gate is an overlay: the app behind it must not be showing.
    expect(screen.queryByTestId("app")).not.toBeInTheDocument();
  });

  it("gives that branch the router context its chat needs", async () => {
    // 42feaffd4's case. The inner router is gone, so this only holds if the
    // outer one reaches the gate's subtree. Move the app's router below the
    // gate and this fails rather than silently degrading.
    renderInAppRouter(
      <BootstrapGate>
        <div data-testid="app">app</div>
      </BootstrapGate>,
      false,
    );
    await screen.findByTestId("bootstrap-chat");
    await waitFor(() => expect(mocks.sawRouterContext).toBe(true));
  });

  it("leaves the onboarded branch rendering the app unchanged", async () => {
    renderInAppRouter(
      <BootstrapGate>
        <div data-testid="app">app</div>
      </BootstrapGate>,
      true,
    );
    expect(await screen.findByTestId("app")).toBeInTheDocument();
    expect(screen.queryByTestId("bootstrap-chat")).not.toBeInTheDocument();
  });

  it("confirms the invariant this fix is built on", () => {
    // Documented here rather than assumed, because the same shape exists
    // elsewhere in the setup gates: a second router inside the app's router is
    // a hard throw, not a warning or a degraded mode.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() =>
        render(
          <MemoryRouter>
            <BrowserRouter>
              <div>nested</div>
            </BrowserRouter>
          </MemoryRouter>,
        ),
      ).toThrow(/cannot render a <Router> inside another <Router>/i);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("BootstrapGate bypass routes and explicit kickoff retry (T-1208)", () => {
  it("recognizes /admin/vault/*, /admin/backups/*, and /admin/routers/<id> as pre-onboarding bypass paths", () => {
    expect(isBootstrapBypassPath("/admin/vault")).toBe(true);
    expect(isBootstrapBypassPath("/admin/vault/")).toBe(true);
    expect(isBootstrapBypassPath("/admin/vault/items")).toBe(true);
    expect(isBootstrapBypassPath("/admin/backups")).toBe(true);
    expect(isBootstrapBypassPath("/admin/backups/restore")).toBe(true);
    expect(isBootstrapBypassPath("/admin/routers/cliproxy")).toBe(true);
    expect(isBootstrapBypassPath("/admin/routers/cliproxy/")).toBe(true);
    expect(isBootstrapBypassPath("/")).toBe(false);
    expect(isBootstrapBypassPath("/admin/accounts")).toBe(false);
    expect(isBootstrapBypassPath("/admin/routers")).toBe(false);
    expect(isBootstrapBypassPath("/admin/routers/")).toBe(false);
    expect(isBootstrapBypassPath("/admin/routers/cliproxy/extra")).toBe(false);
    expect(isBootstrapBypassPath("/admin/routers-other")).toBe(false);
    expect(isBootstrapBypassPath("/admin/vault-other")).toBe(false);
    expect(isBootstrapBypassPath("/admin/backups-other")).toBe(false);
  });

  it.each([
    "/admin/vault",
    "/admin/vault/items",
    "/admin/backups",
    "/admin/backups/restore",
    "/admin/routers/cliproxy",
  ])("passes %s through BootstrapGate during onboarding without mounting BootstrapChat or calling kickoff", async (route) => {
    function OnboardedProbe() {
      return <div data-testid="app" data-onboarded={String(useBootstrapOnboarded())}>app</div>;
    }
    const { gw } = renderInAppRouter(
      <BootstrapGate>
        <OnboardedProbe />
      </BootstrapGate>,
      false,
      { initialEntries: [route] },
    );

    const app = await screen.findByTestId("app");
    expect(app).toHaveAttribute("data-onboarded", "false");
    expect(screen.queryByTestId("bootstrap-chat")).not.toBeInTheDocument();
    await waitFor(() => expect(gw.request).toHaveBeenCalledWith("onboarding.status", {}));
    expect(app).toHaveAttribute("data-onboarded", "false");
    expect(gw.request.mock.calls.map(([method]) => method)).not.toContain("onboarding.kickoff");
  });

  it("reports onboarded=true on bypass routes once the server confirms onboarding is complete", async () => {
    function OnboardedProbe() {
      return <div data-testid="app" data-onboarded={String(useBootstrapOnboarded())}>app</div>;
    }
    renderInAppRouter(
      <BootstrapGate>
        <OnboardedProbe />
      </BootstrapGate>,
      true,
      { initialEntries: ["/admin/backups/restore"] },
    );

    await waitFor(() => expect(screen.getByTestId("app")).toHaveAttribute("data-onboarded", "true"));
  });

  it("still blocks non-bypass admin routes during onboarding", async () => {
    const { gw } = renderInAppRouter(
      <BootstrapGate>
        <div data-testid="app">app</div>
      </BootstrapGate>,
      false,
      { initialEntries: ["/admin/accounts"] },
    );

    expect(await screen.findByTestId("bootstrap-chat")).toBeInTheDocument();
    expect(screen.queryByTestId("app")).not.toBeInTheDocument();
    await waitFor(() => expect(gw.request).toHaveBeenCalledWith("onboarding.kickoff", expect.any(Object)));
  });

  it("shows the error banner when reload reports a prior kickoff failure and retries explicitly on Try again", async () => {
    const { gw } = renderInAppRouter(
      <BootstrapGate>
        <div data-testid="app">app</div>
      </BootstrapGate>,
      false,
      { kickoffPayload: { ensured: false, reason: "failed" } },
    );

    expect(await screen.findByTestId("bootstrap-chat")).toBeInTheDocument();
    expect(await screen.findByText("Your AI provider returned an error")).toBeInTheDocument();
    expect(gw.request).toHaveBeenCalledWith("onboarding.kickoff", expect.any(Object));

    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    await waitFor(() =>
      expect(gw.request).toHaveBeenCalledWith("onboarding.kickoff", expect.objectContaining({ retry: true })),
    );
  });

  it("passes the browser languageHint and timezoneHint on onboarding.kickoff", async () => {
    const origLang = Object.getOwnPropertyDescriptor(navigator, "language");
    const origLangs = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "language", { value: "it-IT", configurable: true });
    Object.defineProperty(navigator, "languages", { value: ["it-IT", "en-US"], configurable: true });
    try {
      const { gw } = renderInAppRouter(
        <BootstrapGate>
          <div data-testid="app">app</div>
        </BootstrapGate>,
        false,
        { initialEntries: ["/"] },
      );

      expect(await screen.findByTestId("bootstrap-chat")).toBeInTheDocument();
      await waitFor(() =>
        expect(gw.request).toHaveBeenCalledWith(
          "onboarding.kickoff",
          expect.objectContaining({
            languageHint: "it-IT",
            timezoneHint: expect.any(String),
          }),
        ),
      );
    } finally {
      if (origLang) Object.defineProperty(navigator, "language", origLang);
      else delete (navigator as { language?: unknown }).language;
      if (origLangs) Object.defineProperty(navigator, "languages", origLangs);
      else delete (navigator as { languages?: unknown }).languages;
    }
  });
});
