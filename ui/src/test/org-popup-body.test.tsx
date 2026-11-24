/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OrgPopupBody from "@/components/org-popup/OrgPopupBody";
import { forgetAllAnswered } from "@/components/org-popup/answered-store";
import type { OrgSession, OrgWaitingItem } from "@/components/org-popup/org-types";
import { GatewayContext } from "@/gateway/store";
import { ADA, ARCM, MAI, NOW, SESSIONS, UIM, ask, plain, session } from "./org-popup-fixtures";

const mocks = vi.hoisted(() => ({ openChat: vi.fn(), prefill: vi.fn() }));
vi.mock("@/hooks/useOpenChat", () => ({ useOpenChat: () => mocks.openChat }));
vi.mock("@/lib/composer-prefill", () => ({ prefillComposer: mocks.prefill }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "main", name: "Mia" }] }));
vi.mock("@/gateway/hooks", async (original) => ({ ...(await original<object>()), useGatewayStatus: () => ({ status: "connected", error: null }) }));
// Rows appear and leave at once, so a test reads the list the moment it changes.
vi.mock("framer-motion", async (original) => ({ ...(await original<typeof import("framer-motion")>()), useReducedMotion: () => true }));

type World = { sessions: OrgSession[]; waiting: OrgWaitingItem[] };

function world(initial: World) {
  let current = initial;
  const listeners = new Set<(payload: unknown) => void>();
  const sent: Array<Record<string, unknown>> = [];
  const gw = {
    status: "connected",
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "arc.tree") return { ok: true, payload: { ok: true, rootKey: MAI, sessions: current.sessions, divisions: [{ id: "ui", name: "Arc UI" }], truncated: false } };
      if (method === "arc.waiting") return { ok: true, payload: { ok: true, items: current.waiting, truncated: false } };
      if (method === "chat.send") {
        sent.push(params);
        return { ok: true, payload: {} };
      }
      return { ok: false, error: { message: "unknown" } };
    }),
    on: (_event: string, handler: (payload: unknown) => void) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
  return {
    gw,
    sent,
    /** The arc changes and the gateway says so. */
    change: (next: World) => {
      current = next;
      for (const listener of listeners) listener({ what: "journal", rootKey: MAI, sessionKey: ARCM });
    },
  };
}

function mount(initial: World = { sessions: SESSIONS, waiting: [ask()] }, onClose = vi.fn()) {
  const w = world(initial);
  const view = render(
    <MemoryRouter>
      <GatewayContext.Provider value={w.gw as unknown as React.ContextType<typeof GatewayContext>}>
        <OrgPopupBody sessionKey={UIM} onClose={onClose} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return { ...w, onClose, view };
}

const treeNames = () => screen.getAllByTestId("org-tree-row").map((row) => row.querySelector("b")?.textContent);
const needTitles = () => screen.queryAllByTestId("org-need").map((card) => card.querySelector("h4")?.textContent);

beforeEach(() => {
  forgetAllAnswered();
  mocks.openChat.mockClear();
  mocks.prefill.mockClear();
});
afterEach(cleanup);

describe("the organisation pop-up", () => {
  it("shows what needs you with its choices, the recent chats, the tree, and the totals", async () => {
    mount();
    expect(await screen.findByText("Waits on Sam: merge #178")).toBeTruthy();
    // A question for the person is hard to undo (urgency major or above), so each choice is answered in the chat.
    expect(screen.getByText("Hard to undo, so you answer in the chat.")).toBeTruthy();
    // One per choice, and the one beside the free-answer box.
    expect(screen.getAllByRole("button", { name: "Answer in the chat" })).toHaveLength(3);
    expect(screen.getByText("Merge")).toBeTruthy();
    expect(screen.getByText("Hold")).toBeTruthy();
    expect(screen.getByText(/Default: Hold by/)).toBeTruthy();
    expect(screen.getAllByTestId("org-recent-row").length).toBeGreaterThan(0);
    // The chat's own lead chain is open, so the person sees where they are.
    expect(screen.getAllByTestId("org-tree-row").length).toBe(4);
    expect(screen.getByTestId("org-popup-summary").textContent).toBe("2 running · 1 needs you · 1 failed");
    expect(screen.getByRole("button", { name: /Open full map/ })).toBeTruthy();
  });

  it("a hard-to-undo question has no one-tap buttons: each choice opens the chat with the answer typed, and nothing is sent", async () => {
    const { sent, onClose } = mount();
    await screen.findByText("Hard to undo, so you answer in the chat.");
    expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
    const [first] = screen.getAllByRole("button", { name: "Answer in the chat" });
    fireEvent.click(first);
    expect(mocks.prefill).toHaveBeenCalledWith(ARCM, 'Answer to "Waits on Sam: merge #178": Merge');
    expect(mocks.openChat).toHaveBeenCalledWith(ARCM);
    expect(onClose).toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it("a click on a row opens its chat and closes the pop-up", async () => {
    const { onClose } = mount();
    const rows = await screen.findAllByTestId("org-tree-row");
    fireEvent.click(within(rows[3]).getByText("Ada"));
    expect(mocks.openChat).toHaveBeenCalledWith(ADA);
    expect(onClose).toHaveBeenCalled();
  });

  it("the chevron opens and closes the sessions under a row", async () => {
    mount({ sessions: [SESSIONS[0], { ...SESSIONS[1], parentKey: MAI }, { ...SESSIONS[2], parentKey: ARCM }], waiting: [] });
    await screen.findAllByTestId("org-tree-row");
    expect(screen.getAllByTestId("org-tree-row")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Hide the team of Mai" }));
    await waitFor(() => expect(screen.getAllByTestId("org-tree-row")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Show the team of Mai" }));
    await waitFor(() => expect(screen.getAllByTestId("org-tree-row").length).toBeGreaterThan(1));
  });

  it("search lists matching agents and a click opens one", async () => {
    mount();
    await screen.findByTestId("org-need");
    fireEvent.change(screen.getByLabelText("Search the organisation"), { target: { value: "lint failed" } });
    const rows = await screen.findAllByTestId("org-search-row");
    expect(rows).toHaveLength(1);
    fireEvent.click(rows[0]);
    expect(mocks.openChat).toHaveBeenCalledWith(ADA);
  });

  it("the first Escape in a search ends the search and is not heard by the pop-up", async () => {
    const outer = vi.fn();
    mount();
    document.addEventListener("keydown", outer);
    const box = await screen.findByLabelText("Search the organisation");
    fireEvent.change(box, { target: { value: "ada" } });
    fireEvent.keyDown(box, { key: "Escape" });
    expect((box as HTMLInputElement).value).toBe("");
    expect(outer).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(outer).toHaveBeenCalled();
    document.removeEventListener("keydown", outer);
  });
});

const notes = (count: number, over: Partial<OrgWaitingItem> = {}) =>
  Array.from({ length: count }, (_, i) =>
    plain({ id: 100 + i, taskId: `P-${i}`, headline: `Sam away until the morning (${i})`, since: NOW - i * 1000, urgency: i % 2 ? "major" : "routine", ...over }),
  );

describe("what waits, and for whom", () => {
  it("fifty plain waiting entries are not questions: no Needs you, no answer box, and a closed Waiting on others that the footer agrees with", async () => {
    const { onClose } = mount({ sessions: SESSIONS, waiting: notes(50) });
    const toggle = await screen.findByRole("button", { name: /Waiting on others/ });
    expect(screen.queryByText(/^Needs you/)).toBeNull();
    expect(screen.queryAllByTestId("org-need")).toHaveLength(0);
    expect(toggle.textContent).toBe("Waiting on others · 50");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryAllByTestId("org-waiting-row")).toHaveLength(0);
    expect(screen.getByTestId("org-popup-summary").textContent).toBe("2 running · 50 waiting · 1 failed");

    fireEvent.click(toggle);
    const rows = await screen.findAllByTestId("org-waiting-row");
    expect(rows).toHaveLength(50);
    expect(screen.queryByLabelText(/Your answer to/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Send|Answer in the chat)$/ })).toBeNull();
    fireEvent.click(rows[0]);
    expect(mocks.openChat).toHaveBeenCalledWith(ARCM);
    expect(onClose).toHaveBeenCalled();
  });

  it("a question shows in Needs you with the plain entries beside it under Waiting on others, and the footer counts both", async () => {
    mount({ sessions: SESSIONS, waiting: [ask(), ...notes(3)] });
    await screen.findByTestId("org-need");
    expect(needTitles()).toEqual(["Waits on Sam: merge #178"]);
    expect(screen.getByText("Needs you · 1")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Waiting on others/ }).textContent).toBe("Waiting on others · 3");
    expect(screen.getByTestId("org-popup-summary").textContent).toBe("2 running · 1 needs you · 3 waiting · 1 failed");
  });

  it("an entry nobody can close is shown nowhere: no task id, or a session that has ended", async () => {
    const sessions = SESSIONS.map((one) => (one.key === UIM ? { ...one, state: "killed" } : one));
    mount({
      sessions,
      waiting: [ask({ id: 1, taskId: null }), plain({ id: 2, taskId: null }), ask({ id: 3, taskId: "T-u", sessionKey: UIM }), plain({ id: 4, taskId: "T-v", sessionKey: UIM })],
    });
    await screen.findAllByTestId("org-tree-row");
    expect(screen.queryAllByTestId("org-need")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Waiting on others/ })).toBeNull();
    expect(screen.getByTestId("org-popup-summary").textContent).toBe("2 running · 2 failed");
  });
});

describe("the screen never moves under input", () => {
  const arrival = ask({ id: 9, taskId: "T-9", since: 1, headline: "A newer question arrives", options: ["Yes", "No"] });

  it("a first read that arrives under the pointer shows at once: nothing is held until there is something to hold", async () => {
    mount();
    fireEvent.pointerEnter(screen.getByTestId("org-popup-body"));
    expect(await screen.findByText("Waits on Sam: merge #178")).toBeTruthy();
  });

  it("while a text box has focus a live update waits, and the typed answer and the order stay put; on blur it applies", async () => {
    const { change } = mount();
    await screen.findByText("Waits on Sam: merge #178");
    const box = screen.getByLabelText(/Your answer to/) as HTMLInputElement;
    act(() => box.focus());
    fireEvent.change(box, { target: { value: "Merge after the" } });
    const before = needTitles();

    change({ sessions: SESSIONS, waiting: [arrival, ask()] });
    await waitFor(() => expect(screen.getByTestId("org-popup-summary").textContent).toBe("New activity, shown when you finish"), { timeout: 4000 });
    expect(needTitles()).toEqual(before);
    expect((screen.getByLabelText(/Your answer to Waits/) as HTMLInputElement).value).toBe("Merge after the");

    act(() => box.blur());
    await waitFor(() => expect(needTitles()).toEqual(["A newer question arrives", "Waits on Sam: merge #178"]));
    expect(screen.getByTestId("org-popup-summary").textContent).toBe("2 running · 2 need you · 1 failed");
  }, 10_000);

  it("Escape in the search ends the input, so what waited applies", async () => {
    const { change } = mount();
    await screen.findByTestId("org-need");
    const search = screen.getByLabelText("Search the organisation") as HTMLInputElement;
    act(() => search.focus());
    fireEvent.change(search, { target: { value: "lint" } });
    change({ sessions: SESSIONS, waiting: [arrival, ask()] });
    await waitFor(() => expect(screen.getByTestId("org-popup-summary").textContent).toBe("New activity, shown when you finish"), { timeout: 4000 });
    fireEvent.keyDown(search, { key: "Escape" });
    await waitFor(() => expect(needTitles()).toContain("A newer question arrives"));
  }, 10_000);

  it("while the search has focus the results do not change under it", async () => {
    const { change } = mount();
    await screen.findByTestId("org-need");
    const search = screen.getByLabelText("Search the organisation");
    act(() => (search as HTMLInputElement).focus());
    fireEvent.change(search, { target: { value: "lint" } });
    expect(await screen.findAllByTestId("org-search-row")).toHaveLength(1);

    change({ sessions: [...SESSIONS, session("agent:coder:chat:two", { title: "Hawk", parentKey: UIM, depth: 4, statusLine: "Lint again" })], waiting: [] });
    await waitFor(() => expect(screen.getByTestId("org-popup-summary").textContent).toBe("New activity, shown when you finish"), { timeout: 4000 });
    expect(screen.getAllByTestId("org-search-row")).toHaveLength(1);

    act(() => (search as HTMLInputElement).blur());
    await waitFor(() => expect(screen.getAllByTestId("org-search-row")).toHaveLength(2));
  }, 10_000);

  it("while the pointer is over the rows a live update waits, and applies when the pointer leaves", async () => {
    const { change } = mount();
    await screen.findByTestId("org-need");
    const body = screen.getByTestId("org-popup-body");
    fireEvent.pointerEnter(body);
    change({ sessions: SESSIONS, waiting: [] });
    await waitFor(() => expect(screen.getByTestId("org-popup-summary").textContent).toBe("New activity, shown when you finish"), { timeout: 4000 });
    expect(needTitles()).toEqual(["Waits on Sam: merge #178"]);
    fireEvent.pointerLeave(body);
    await waitFor(() => expect(needTitles()).toEqual([]));
  }, 10_000);

  it("a row moved by a live update is reordered, and only once the person is done", async () => {
    const siblings = (first: number, second: number): World => ({
      sessions: [SESSIONS[0], { ...SESSIONS[first], parentKey: MAI }, { ...SESSIONS[second], parentKey: MAI }],
      waiting: [],
    });
    const { change } = mount(siblings(1, 2));
    await screen.findAllByTestId("org-tree-row");
    expect(treeNames()).toEqual(["Mai", "Arc manager", "UI manager"]);

    const body = screen.getByTestId("org-popup-body");
    fireEvent.pointerEnter(body);
    change(siblings(2, 1));
    await waitFor(() => expect(screen.getByTestId("org-popup-summary").textContent).toBe("New activity, shown when you finish"), { timeout: 4000 });
    expect(treeNames()).toEqual(["Mai", "Arc manager", "UI manager"]);

    fireEvent.pointerLeave(body);
    await waitFor(() => expect(treeNames()).toEqual(["Mai", "UI manager", "Arc manager"]));
  }, 10_000);
});
