/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArcGoAhead } from "@/components/chat/ArcGoAhead";
import { GatewayContext } from "@/gateway/store";
import { rememberSessions } from "@/hooks/useKnownSession";
import { useSessionTeam } from "@/hooks/useSessionTeam";
import type { SessionGroupMemberRow } from "@/monitors/hooks";

// The event subscription is not what this test is about, and it wants the live stream.
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));

/**
 * The arc's go-ahead in its main chat's information panel: shown only where
 * the pill says Main, it says whether the go-ahead is given and what it
 * allows, and gives or withdraws it with `arc.approve`. The main chat of an
 * arc made since 17 Nov 2026 leads no division, so the runtime says which chat
 * it is (`arcMain`, on the top row of a team read); one made before leads the
 * first division itself and is known from its own row.
 */

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:mgr";

function row(key: string, fields: Partial<SessionGroupMemberRow>): SessionGroupMemberRow {
  return { key, agentId: "main", childKeys: [], role: "root", depth: 0, ...fields };
}

function mount(
  sessionKey: string,
  rows: SessionGroupMemberRow[],
  request: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  readOnly = false,
) {
  const gw = { status: "connected", request } as unknown as React.ContextType<typeof GatewayContext>;
  rememberSessions(gw, rows);
  return render(
    <GatewayContext.Provider value={gw}>
      <ArcGoAhead sessionKey={sessionKey} readOnly={readOnly} />
    </GatewayContext.Provider>,
  );
}

afterEach(cleanup);

describe("the arc's go-ahead", () => {
  it("is not given yet: it says so, says what it allows, and gives it with arc.approve", async () => {
    const given = { ok: true, approved: true, arcApprovedAt: 1_763_190_000_000 };
    const request = vi.fn(async () => ({ ok: true, payload: given }));
    const { container } = mount(MAIN, [row(MAIN, { arcTeamsLed: ["div-a1b2"] })], request);

    const section = container.querySelector("[data-arc-go-ahead]")!;
    expect(section.getAttribute("data-arc-go-ahead")).toBe("not-given");
    expect(section.textContent).toContain("Not given");
    expect(section.textContent).toContain("agents in this arc may act on your brief");
    expect(section.textContent).toContain("models outside routing");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Give this arc the go-ahead" }));
    });
    expect(request).toHaveBeenCalledWith("arc.approve", { sessionKey: MAIN, approved: true });
    await waitFor(() => expect(section.getAttribute("data-arc-go-ahead")).toBe("given"));
    expect(section.querySelector("[data-arc-go-ahead-state]")?.textContent).toMatch(/^Given /);
    expect(screen.getByRole("button", { name: "Withdraw" })).toBeTruthy();
  });

  it("is given: Withdraw takes it back", async () => {
    const request = vi.fn(async () => ({ ok: true, payload: { ok: true, approved: false } }));
    const key = `${MAIN}:given`;
    const rows = [row(key, { arcTeamsLed: ["div-a1b2"], arcApprovedAt: 1_763_190_000_000 })];
    const { container } = mount(key, rows, request);

    expect(container.querySelector("[data-arc-go-ahead]")?.getAttribute("data-arc-go-ahead")).toBe("given");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Withdraw" }));
    });
    expect(request).toHaveBeenCalledWith("arc.approve", { sessionKey: key, approved: false });
    await waitFor(() =>
      expect(container.querySelector("[data-arc-go-ahead]")?.getAttribute("data-arc-go-ahead")).toBe("not-given"),
    );
  });

  it("shows the runtime's words when the change is refused, and keeps the state the runtime has", async () => {
    const request = vi.fn(async () => ({
      ok: false,
      error: { code: "INVALID_REQUEST", message: "only the operator gives an arc their go-ahead" },
    }));
    const key = `${MAIN}:refused`;
    const { container } = mount(key, [row(key, { arcTeamsLed: ["div-a1b2"] })], request);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Give this arc the go-ahead" }));
    });
    expect((await screen.findByRole("alert")).textContent).toBe("only the operator gives an arc their go-ahead");
    expect(container.querySelector("[data-arc-go-ahead]")?.getAttribute("data-arc-go-ahead")).toBe("not-given");
  });

  it("is drawn in the management chat of an arc made since 17 Nov, which leads no division", () => {
    const key = `${MAIN}:management`;
    const { container } = mount(key, [row(key, { arcMain: true })], vi.fn());
    expect(container.querySelector("[data-arc-go-ahead]")?.getAttribute("data-arc-go-ahead")).toBe("not-given");
    expect(screen.getByRole("heading", { name: "Go-ahead for this arc" })).toBeTruthy();
  });

  it("is not drawn in a plain top chat with no arc, or in a division's lead", () => {
    const request = vi.fn();
    const plain = mount("agent:main:plain", [row("agent:main:plain", { arcMain: false })], request);
    expect(plain.container.querySelector("[data-arc-go-ahead]")).toBeNull();
    cleanup();

    // A division's lead since 17 Nov is in the division it leads, and has a chat above it.
    const division = "leaflet-3f9a1c2e77b0";
    const lead = mount(
      MANAGER,
      [row(MANAGER, { arcTeam: division, arcTeamsLed: [division], sessionRole: "manager" })],
      request,
    );
    expect(lead.container.querySelector("[data-arc-go-ahead]")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("is drawn only in an arc's main chat, and never for a reader who cannot change the chat", () => {
    const request = vi.fn();
    const manager = mount(
      MANAGER,
      [row(MANAGER, { arcTeam: "div-a1b2", arcTeamsLed: ["div-c3d4"], sessionRole: "manager" })],
      request,
    );
    expect(manager.container.querySelector("[data-arc-go-ahead]")).toBeNull();
    cleanup();

    const plain = mount("agent:main:plain", [row("agent:main:plain", {})], request);
    expect(plain.container.querySelector("[data-arc-go-ahead]")).toBeNull();
    cleanup();

    const key = `${MAIN}:shared`;
    const shared = mount(key, [row(key, { arcTeamsLed: ["div-a1b2"] })], request, true);
    expect(shared.container.querySelector("[data-arc-go-ahead]")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
});

describe("the go-ahead, from the team read that tells the browser which chat is the main chat", () => {
  const MANAGEMENT = "agent:main:chat:management-1";
  const DIVISION_LEAD = "agent:main:subagent:lead-1";

  /** What `useSessionTeam` does for the open chat, with the go-ahead beneath it as in the chat's information panel. */
  function Panel({ sessionKey }: { sessionKey: string }) {
    useSessionTeam(sessionKey);
    return <ArcGoAhead sessionKey={sessionKey} />;
  }

  function mountTeam(sessionKey: string, current: Partial<SessionGroupMemberRow>) {
    const request = vi.fn(async () => ({
      ok: true,
      payload: {
        team: {
          rootKey: sessionKey,
          depthMax: 0,
          leads: [],
          current: row(sessionKey, current),
          helpers: { active: [], moreCount: 0 },
          totalHelpers: 0,
        },
      },
    }));
    const gw = { status: "connected", request } as unknown as React.ContextType<typeof GatewayContext>;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <GatewayContext.Provider value={gw}>
          <Panel sessionKey={sessionKey} />
        </GatewayContext.Provider>
      </QueryClientProvider>,
    );
    return { gw, ...view };
  }

  it("appears once the read of the open chat says it is the main chat", async () => {
    const { container } = mountTeam(MANAGEMENT, { arcMain: true });
    await waitFor(() => expect(container.querySelector("[data-arc-go-ahead]")).not.toBeNull());
  });

  it("stays when another chat's read lists it unlooked, and goes when a read says it is not", async () => {
    const { gw, container } = mountTeam(MANAGEMENT, { arcMain: true });
    await waitFor(() => expect(container.querySelector("[data-arc-go-ahead]")).not.toBeNull());

    // The read of a division's lead lists the chat above it, and only proves the positive.
    act(() => rememberSessions(gw, [row(MANAGEMENT, { displayName: "Management" })]));
    expect(container.querySelector("[data-arc-go-ahead]")).not.toBeNull();

    act(() => rememberSessions(gw, [row(MANAGEMENT, { arcMain: false })]));
    expect(container.querySelector("[data-arc-go-ahead]")).toBeNull();
  });

  it("does not appear in a division's lead, whose read lists the main chat above it as main", async () => {
    const request = vi.fn(async () => ({
      ok: true,
      payload: {
        team: {
          rootKey: MANAGEMENT,
          depthMax: 1,
          leads: [row(MANAGEMENT, { arcMain: true })],
          current: row(DIVISION_LEAD, {
            parentKey: MANAGEMENT,
            depth: 1,
            role: "child",
            arcTeam: "div-a1b2",
            arcTeamsLed: ["div-a1b2"],
            sessionRole: "manager",
            arcMain: false,
          }),
          helpers: { active: [], moreCount: 0 },
          totalHelpers: 0,
        },
      },
    }));
    const gw = { status: "connected", request } as unknown as React.ContextType<typeof GatewayContext>;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <GatewayContext.Provider value={gw}>
          <Panel sessionKey={DIVISION_LEAD} />
          <ArcGoAhead sessionKey={MANAGEMENT} />
        </GatewayContext.Provider>
      </QueryClientProvider>,
    );
    // The main chat's panel is the proof the read landed; the division lead's own draws none beside it.
    await waitFor(() => expect(container.querySelectorAll("[data-arc-go-ahead]")).toHaveLength(1));
    expect(request).toHaveBeenCalledWith("session_team.get", { sessionKey: DIVISION_LEAD });
  });
});
