/** @vitest-environment jsdom */

/**
 * #616's sibling. `UpdateGate` opened a `<BrowserRouter>` on four of its
 * branches while `App.tsx:119` had already opened the app's — and the gate has
 * exactly one home, `App.tsx:133`, inside it. React Router 6 refuses to nest,
 * so each of those branches threw and blanked the screen during a version
 * roll, which is the only time this gate renders at all.
 *
 * The reason it survived is worth stating: the gate's existing suite renders
 * `<UpdateGate>` with no router above it, so the nesting it shipped could not
 * occur there. Every test below renders the production shape instead — inside
 * a router — and one per former router site:
 *
 *   the live walkthrough (the banner tree), the waiting screen, the completion
 *   screen, and the forced preview.
 *
 * The invariant itself — that a nested router is a hard throw and not a
 * warning — is proved by an executed render in `bootstrap-gate-router.test.tsx`
 * rather than restated here.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useNavigate, useSearchParams } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UpdateGate } from "@/components/setup/UpdateGate";
import { GatewayContext } from "@/gateway/store";

const mocks = vi.hoisted(() => ({ sawRouterContext: false }));

vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

// The one dependency that made a router load-bearing here: it calls both hooks
// at its top level. With no router above the gate this throws, so the test that
// renders it also proves the app's router still reaches the subtree.
vi.mock("@/components/chat-artifacts/ChatArtifactWorkspace", () => {
  function MockChatArtifactWorkspace() {
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    mocks.sawRouterContext = typeof navigate === "function" && !!searchParams;
    return <div data-testid="update-chat" />;
  }
  return { default: MockChatArtifactWorkspace };
});

vi.mock("@/components/settings/ProvidersSection", () => ({
  ProvidersSection: () => <div data-testid="providers-section" />,
}));

const CANONICAL = "agent:main:aa:11111111-2222-4333-8444-555555555555";
const OTHER_WINDOW = "agent:main:aa:99999999-8888-4777-8666-555555555555";

function status(over: Record<string, unknown> = {}) {
  return {
    pending: true,
    lastVersion: "1.0.0",
    currentVersion: "1.1.0",
    clearedReason: null,
    disabledReason: null,
    walkthroughSessionKey: CANONICAL,
    inProgress: null,
    ...over,
  };
}

/** Answers the walkthrough's preparation RPCs; `update.status` is the knob. */
function gatewayReturning(next: () => Record<string, unknown>) {
  const request = vi.fn(async (method: string) => {
    if (method === "update.status") return { ok: true, payload: next() };
    if (method === "session_index.get") return { ok: true, payload: { session: null } };
    if (method === "session_index.assignInitial") return { ok: true, payload: { ok: true } };
    if (method === "update.skip") {
      return { ok: true, payload: { ok: true, outcome: "operator-deferred", lastVersion: "1.0.0" } };
    }
    return { ok: true, payload: {} };
  });
  return { request, status: "connected" } as never;
}

/** The production shape: the gate inside the app's one router. */
function renderGate(gateway: never) {
  return render(
    <GatewayContext.Provider value={gateway}>
      <MemoryRouter>
        <UpdateGate>
          <div data-testid="app">app</div>
        </UpdateGate>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
}

beforeEach(() => {
  mocks.sawRouterContext = false;
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("UpdateGate inside the app router (#616 sibling)", () => {
  it("renders the live walkthrough without throwing", async () => {
    renderGate(gatewayReturning(() => status()));
    expect(await screen.findByTestId("update-chat")).toBeInTheDocument();
    // The gate is an overlay: the app behind it must stay hidden.
    expect(screen.queryByTestId("app")).not.toBeInTheDocument();
  });

  it("still gives the walkthrough chat its router context", async () => {
    // The reason the wrapper existed. Move the app's router below the gate and
    // this fails rather than silently degrading.
    renderGate(gatewayReturning(() => status()));
    await screen.findByTestId("update-chat");
    await waitFor(() => expect(mocks.sawRouterContext).toBe(true));
  });

  it("renders the waiting screen when a walkthrough is running elsewhere", async () => {
    renderGate(
      gatewayReturning(() => status({ inProgress: { sessionKey: OTHER_WINDOW } })),
    );
    expect(
      await screen.findByText(/already being walked through in another window or chat/i),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("update-chat")).not.toBeInTheDocument();
  });

  it("renders the completion screen when the walkthrough finishes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let pending = true;
    renderGate(gatewayReturning(() => status({ pending })));
    await screen.findByTestId("update-chat");
    // pending latched hasShownGate; the next poll clears it and the gate hands
    // over with the completion screen rather than yanking the chat away.
    pending = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(await screen.findByText(/you're up to date/i)).toBeInTheDocument();
  });

  it("renders the forced preview, and its completion screen, without throwing", async () => {
    renderGate(gatewayReturning(() => status({ pending: false })));
    await screen.findByTestId("app");

    // The console preview hack — the same render path, no server state.
    await act(async () => {
      (window as unknown as { __forceUpdateGate: () => void }).__forceUpdateGate();
    });
    expect(await screen.findByTestId("update-chat")).toBeInTheDocument();

    // Skipping a previewed update flips the forced snapshot to not-pending,
    // which is the fourth branch that used to open a router of its own.
    fireEvent.click(screen.getByRole("button", { name: /skip update/i }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /skip update/i }));
    // "Player One is ready to use" rather than "You're up to date": a skip clears as
    // operator-deferred, which is the completion screen's follow-up wording.
    expect(await screen.findByText(/player-one is ready to use/i)).toBeInTheDocument();
  });
});
