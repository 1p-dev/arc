/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArcGoAhead } from "@/components/chat/ArcGoAhead";
import { GatewayContext } from "@/gateway/store";
import { rememberSessions } from "@/hooks/useKnownSession";
import type { SessionGroupMemberRow } from "@/monitors/hooks";

/**
 * The arc's go-ahead in its main chat's information panel: shown only where
 * the pill says Main, it says whether the go-ahead is given and what it
 * allows, and gives or withdraws it with `arc.approve`.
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
