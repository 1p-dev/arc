/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OrgPopupBody from "@/components/org-popup/OrgPopupBody";
import { RecentRows } from "@/components/org-popup/RecentRows";
import { ANSWERED_SHOWN_MS } from "@/components/org-popup/answered-needs";
import type { OrgNeedItem, OrgSession, OrgWaitingItem } from "@/components/org-popup/org-types";
import { GatewayContext } from "@/gateway/store";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";
import type { AgentEntry } from "@/monitors/agents";
import { ADA, ARCM, CROWD, CROWD_ORDER, MAI, NOW, SESSIONS, UIM, helper, need, session, waiting } from "./org-popup-fixtures";

const mocks = vi.hoisted(() => ({ openChat: vi.fn(), openFullMap: vi.fn(async () => "panel") }));
vi.mock("@/components/apps/useOpenFullMap", () => ({ useOpenFullMap: () => mocks.openFullMap }));
vi.mock("@/hooks/useOpenChat", () => ({ useOpenChat: () => mocks.openChat }));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "main", name: "Mia" },
    { id: "coder", name: "Hawk", identity: { avatarUrl: "/__avatars__/coder.png" } },
  ],
}));
vi.mock("@/gateway/hooks", async (original) => ({ ...(await original<object>()), useGatewayStatus: () => ({ status: "connected", error: null }) }));
// Rows appear and leave at once, so a test reads the list the moment it changes.
vi.mock("framer-motion", async (original) => ({ ...(await original<typeof import("framer-motion")>()), useReducedMotion: () => true }));

type World = { sessions: OrgSession[]; waiting: OrgWaitingItem[]; needs: OrgNeedItem[] };

const QUESTION = { what: "session", sessionKey: ARCM, reason: "question" };

function world(initial: World) {
  let current = initial;
  let refuseAnswersWith: string | null = null;
  const listeners = new Set<(payload: unknown) => void>();
  const announce = (payload: unknown) => {
    for (const listener of listeners) listener(payload);
  };
  /** What reached `operator.respondToRequest`, and anything else that would have put words in a chat. */
  const answers: Array<Record<string, unknown>> = [];
  const chatSends: Array<Record<string, unknown>> = [];
  const gw = {
    status: "connected",
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "arc.tree") return { ok: true, payload: { ok: true, rootKey: MAI, sessions: current.sessions, divisions: [{ id: "ui", name: "Arc UI" }], truncated: false } };
      if (method === "arc.waiting") return { ok: true, payload: { ok: true, items: current.waiting, truncated: false } };
      if (method === "arc.needs") return { ok: true, payload: { ok: true, rootKey: MAI, items: current.needs, truncated: false } };
      if (method === "operator.respondToRequest") {
        answers.push(params);
        if (refuseAnswersWith) return { ok: false, payload: { ok: false, sourceHandled: false, error: refuseAnswersWith } };
        // As the runtime does: the request leaves the list, and the asking chat's change is announced.
        current = { ...current, needs: current.needs.filter((item) => item.id !== params.requestId) };
        announce(QUESTION);
        return { ok: true, payload: { ok: true, sourceHandled: true, request: { id: params.requestId, status: "answered" } } };
      }
      if (method === "chat.send") {
        chatSends.push(params);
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
    answers,
    chatSends,
    refuseAnswers: (error: string) => {
      refuseAnswersWith = error;
    },
    /** The arc changes and the gateway says so. */
    change: (next: World, payload: unknown = { what: "journal", rootKey: MAI, sessionKey: ARCM }) => {
      current = next;
      announce(payload);
    },
  };
}

function mount(initial: World = { sessions: SESSIONS, waiting: [], needs: [need()] }, onClose = vi.fn()) {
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
  mocks.openChat.mockClear();
  mocks.openFullMap.mockClear();
});
afterEach(cleanup);

describe("the organisation pop-up", () => {
  it("shows what you are asked with its context and choices, the recent chats, the tree, and the totals", async () => {
    mount();
    expect(await screen.findByText("Merge #178 into main?")).toBeTruthy();
    expect(screen.getByTestId("org-need-context").textContent).toBe("I recommend Merge: the tests pass on afl. With no answer by 22:00 I hold the release.");
    // One tap per choice, and a box beside them.
    expect(screen.getByRole("button", { name: "Merge" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hold" })).toBeTruthy();
    expect(screen.getByLabelText(/Your answer to/)).toBeTruthy();
    expect(screen.getAllByTestId("org-recent-row").length).toBeGreaterThan(0);
    // The chat's own lead chain is open, so the person sees where they are.
    expect(screen.getAllByTestId("org-tree-row").length).toBe(4);
    expect(screen.getByText("Needs you · 1")).toBeTruthy();
    expect(screen.getByTestId("org-popup-summary").textContent).toBe("2 running · 1 needs you · 1 failed");
    expect(screen.getByRole("button", { name: /Open full map/ })).toBeTruthy();
  });

  it("a tap on a choice answers through operator.respondToRequest with the request's id, via in-app, and sends nothing into any chat", async () => {
    const { answers, chatSends } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Hold" }));
    expect((await screen.findByTestId("org-need-answered")).textContent).toContain("Answered: Hold");
    expect(answers).toEqual([{ requestId: "req-1", answer: "Hold", via: "in-app" }]);
    expect(chatSends).toEqual([]);
    expect(mocks.openChat).not.toHaveBeenCalled();
  });

  it("the box answers the same way, in the person's own words", async () => {
    const { answers } = mount();
    const box = await screen.findByLabelText(/Your answer to/);
    fireEvent.change(box, { target: { value: " Merge after lunch " } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByTestId("org-need-answered")).textContent).toContain("Answered: Merge after lunch");
    expect(answers).toEqual([{ requestId: "req-1", answer: "Merge after lunch", via: "in-app" }]);
  });

  it("an answered card says Answered for a moment, then leaves by its row's exit, and stops counting as needing you at once", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Merge" }));
    expect((await screen.findByTestId("org-need-answered")).textContent).toContain("Answered: Merge");
    // The count drops with the answer; the card is still there, saying what was sent.
    expect(screen.getByTestId("org-popup-summary").textContent).toBe("2 running · 1 failed");
    expect(needTitles()).toEqual(["Merge #178 into main?"]);
    await waitFor(() => expect(needTitles()).toEqual([]), { timeout: ANSWERED_SHOWN_MS + 2500 });
    // The section stays, so the last card left by its own exit, and says so.
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.queryByText(/Needs you ·/)).toBeNull();
    expect(screen.getByTestId("org-needs-none").textContent).toBe("Nothing else needs you.");
  }, 10_000);

  it("an answered card leaves though the pointer is over the rows: the person's own answer moves it, not a live change", async () => {
    mount();
    fireEvent.pointerEnter(await screen.findByTestId("org-popup-body"));
    fireEvent.click(await screen.findByRole("button", { name: "Hold" }));
    await screen.findByTestId("org-need-answered");
    await waitFor(() => expect(needTitles()).toEqual([]), { timeout: ANSWERED_SHOWN_MS + 2500 });
  }, 10_000);

  it("while another card's box has focus an answered card does not leave, so the box being typed in never moves; it leaves on blur", async () => {
    const first = need({ id: "req-1", question: "Merge #178 into main?", since: NOW - 10 * 60_000 });
    const second = need({ id: "req-2", question: "Release v0.4.12 to tenants?", options: ["Release now", "Wait"], since: NOW - 5 * 60_000 });
    mount({ sessions: SESSIONS, waiting: [], needs: [first, second] });
    await screen.findByText("Release v0.4.12 to tenants?");
    const box = screen.getByLabelText(/Your answer to Release/) as HTMLInputElement;
    act(() => box.focus());
    fireEvent.change(box, { target: { value: "Release after the" } });
    fireEvent.click(within(screen.getAllByTestId("org-need")[0]).getByRole("button", { name: "Merge" }));
    await screen.findByTestId("org-need-answered");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ANSWERED_SHOWN_MS + 500));
    });
    expect(needTitles()).toEqual(["Merge #178 into main?", "Release v0.4.12 to tenants?"]);
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe("Release after the");

    act(() => box.blur());
    await waitFor(() => expect(needTitles()).toEqual(["Release v0.4.12 to tenants?"]));
    expect((screen.getByLabelText(/Your answer to Release/) as HTMLInputElement).value).toBe("Release after the");
  }, 10_000);

  it("a question that cannot be answered any more says why in the card's words", async () => {
    const { refuseAnswers, answers } = mount();
    refuseAnswers("already_answered");
    fireEvent.click(await screen.findByRole("button", { name: "Merge" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("This question has been answered already."));
    expect(screen.queryByTestId("org-need-answered")).toBeNull();
    expect(answers).toHaveLength(1);
    refuseAnswers("already_timed_out");
    fireEvent.click(screen.getByRole("button", { name: "Hold" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("This question is not waiting any more."));
  });

  it("an answer goes to the request of the card tapped, and to no other", async () => {
    const first = need({ id: "req-1", question: "Merge #178 into main?", since: NOW - 10 * 60_000 });
    const second = need({ id: "req-2", question: "Release v0.4.12 to tenants?", options: ["Release now", "Wait"], since: NOW - 5 * 60_000, urgency: "urgent", reason: "Cutover window is open.", sessionKey: UIM });
    const { answers } = mount({ sessions: SESSIONS, waiting: [], needs: [second, first] });
    await screen.findByText("Release v0.4.12 to tenants?");
    expect(needTitles()).toEqual(["Merge #178 into main?", "Release v0.4.12 to tenants?"]);
    const card = screen.getAllByTestId("org-need")[1];
    fireEvent.click(within(card).getByRole("button", { name: "Wait" }));
    await within(card).findByTestId("org-need-answered");
    expect(answers).toEqual([{ requestId: "req-2", answer: "Wait", via: "in-app" }]);
    // The other card was not touched.
    expect(within(screen.getAllByTestId("org-need")[0]).getByRole("button", { name: "Merge" })).toBeTruthy();
  });

  it("a question's title opens the asking chat through the open hook and closes the pop-up", async () => {
    const { onClose, answers } = mount();
    const card = await screen.findByTestId("org-need");
    fireEvent.click(within(card).getByRole("button", { name: "Merge #178 into main?" }));
    expect(mocks.openChat).toHaveBeenCalledTimes(1);
    expect(mocks.openChat).toHaveBeenCalledWith(ARCM);
    expect(onClose).toHaveBeenCalled();
    expect(answers).toEqual([]);
  });

  it("no separate Open the chat button is left anywhere in the pop-up: the titles and rows are the click", async () => {
    mount({ sessions: SESSIONS, waiting: [waiting()], needs: [need()] });
    await screen.findByTestId("org-need");
    fireEvent.click(screen.getByRole("button", { name: /Waiting on others/ }));
    await screen.findByTestId("org-waiting-row");
    const names = screen.getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "");
    expect(names.filter((name) => /^open\b/i.test(name))).toEqual(["Open full map"]);
    expect(screen.queryByRole("button", { name: /open (the )?chat/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /open (the )?chat/i })).toBeNull();
  });

  it("a tree row's title opens its chat and closes the pop-up, and does not open or close the team under it", async () => {
    const { onClose } = mount();
    const rows = await screen.findAllByTestId("org-tree-row");
    fireEvent.click(within(rows[3]).getByText("Ada"));
    expect(mocks.openChat).toHaveBeenCalledWith(ADA);
    expect(onClose).toHaveBeenCalled();
    mocks.openChat.mockClear();
    fireEvent.click(within(rows[0]).getByTestId("org-tree-title"));
    expect(mocks.openChat).toHaveBeenCalledTimes(1);
    expect(mocks.openChat).toHaveBeenCalledWith(MAI);
    expect(screen.getAllByTestId("org-tree-row")).toHaveLength(4);
  });

  it("the rest of a tree row with a team opens and closes the team and opens no chat; on a row with none it opens the chat", async () => {
    mount({ sessions: [SESSIONS[0], { ...SESSIONS[1], parentKey: MAI }, { ...SESSIONS[2], parentKey: ARCM }], waiting: [], needs: [] });
    const rows = await screen.findAllByTestId("org-tree-row");
    expect(rows).toHaveLength(3);
    // The face of Mai's row: not the title, not the chevron.
    fireEvent.click(rows[0].querySelector("img") as HTMLImageElement);
    await waitFor(() => expect(screen.getAllByTestId("org-tree-row")).toHaveLength(1));
    expect(screen.getAllByTestId("org-tree-row")[0].getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getAllByTestId("org-tree-row")[0]);
    await waitFor(() => expect(screen.getAllByTestId("org-tree-row")).toHaveLength(3));
    expect(mocks.openChat).not.toHaveBeenCalled();
    // The UI manager has no team: the rest of its row opens its chat.
    fireEvent.click(screen.getAllByTestId("org-tree-row")[2].querySelector("img") as HTMLImageElement);
    expect(mocks.openChat).toHaveBeenCalledWith(UIM);
  });

  it("a tree row's title is a real button reached by Tab, so Enter opens the chat, with a hover and a focus state", async () => {
    mount();
    const titles = await screen.findAllByTestId("org-tree-title");
    for (const title of titles as HTMLButtonElement[]) {
      // A native button turns Enter and Space into its click; jsdom does not, so this pins that it is one.
      expect(title.tagName).toBe("BUTTON");
      expect(title.type).toBe("button");
      expect(title.tabIndex).toBe(0);
      expect(title.className).toMatch(/focus-visible:ring-2/);
      expect(title.querySelector("b")?.className).toMatch(/group-hover\/title:underline/);
    }
    act(() => titles[3].focus());
    expect(document.activeElement).toBe(titles[3]);
  });

  it("the chevron opens and closes the sessions under a row", async () => {
    mount({ sessions: [SESSIONS[0], { ...SESSIONS[1], parentKey: MAI }, { ...SESSIONS[2], parentKey: ARCM }], waiting: [], needs: [] });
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

describe("no internal ids on screen, and every face a real picture", () => {
  const roster: Record<string, AgentEntry> = { coder: { id: "coder", name: "Hawk", isDefault: false } as unknown as AgentEntry };
  const agentOf = (agentId: string): AgentEntry => roster[agentId] ?? ({ id: agentId, isDefault: false } as AgentEntry);

  it("a recent chat with no role or division shows its agent's roster name under its title, never the agent's id, and the whole row opens it", () => {
    const onOpen = vi.fn();
    render(
      <RecentRows
        recent={[
          { key: "agent:coder:chat:a", agentId: "coder", title: "Lunch plan", sub: "", state: "idle", at: NOW - 60_000 },
          { key: "agent:ghost:chat:b", agentId: "ghost", title: "ghost chat", sub: "", state: "idle", at: NOW - 120_000 },
          { key: ADA, agentId: "coder", title: "Ada", sub: "Worker · Arc UI", state: "failed", at: NOW - 180_000 },
        ]}
        now={NOW}
        agentOf={agentOf}
        onOpen={onOpen}
      />,
    );
    const rows = screen.getAllByTestId("org-recent-row");
    expect(within(rows[0]).getByText("Hawk")).toBeTruthy();
    // An agent the roster does not know has no line under its name rather than its id.
    expect(within(rows[1]).queryByText("ghost")).toBeNull();
    expect(within(rows[2]).getByText("Worker · Arc UI")).toBeTruthy();
    for (const row of rows) expect(row.textContent).not.toMatch(/agent:|\bcoder\b/);
    fireEvent.click(rows[0]);
    expect(onOpen).toHaveBeenCalledWith("agent:coder:chat:a");
  });

  it("every face is the agent's own picture from the roster, through the UI's avatar helper, never initials", async () => {
    mount({ sessions: SESSIONS.map((one) => (one.key === ADA ? { ...one, agentId: "coder" } : one)), waiting: [], needs: [need()] });
    const rows = await screen.findAllByTestId("org-tree-row");
    for (const row of rows) expect(row.querySelector("img")).toBeTruthy();
    expect(rows[3].querySelector("img")?.getAttribute("src")).toBe("/__avatars__/coder.png");
    expect(rows[0].querySelector("img")?.getAttribute("src")).toBe(getAgentAvatarUrl({ id: "main", name: "Mia" }));
    const ada = screen.getAllByTestId("org-recent-row").find((row) => row.textContent?.includes("Ada"));
    expect(ada?.querySelector("img")?.getAttribute("src")).toBe("/__avatars__/coder.png");
  });
});

const notes = (count: number, over: Partial<OrgWaitingItem> = {}) =>
  Array.from({ length: count }, (_, i) =>
    waiting({ id: 100 + i, taskId: `P-${i}`, headline: `Sam away until the morning (${i})`, since: NOW - i * 1000, urgency: i % 2 ? "major" : "routine", ...over }),
  );

describe("what waits, and for whom", () => {
  it("fifty waiting journal entries are not questions: no Needs you, no answer box, and a closed Waiting on others that the footer agrees with", async () => {
    const { onClose } = mount({ sessions: SESSIONS, waiting: notes(50), needs: [] });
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
    expect(screen.queryByRole("button", { name: /^Send$/ })).toBeNull();
    fireEvent.click(rows[0]);
    expect(mocks.openChat).toHaveBeenCalledWith(ARCM);
    expect(onClose).toHaveBeenCalled();
  });

  it("a waiting entry that carries options, a recommendation and a default, from a manager at major urgency, is under Waiting on others and not in Needs you", async () => {
    const entry = { ...waiting({ taskId: "T-q", sessionKey: UIM, urgency: "major", headline: "Merge #178 into main?" }), options: ["Merge", "Hold"], recommendation: "Merge", default: "Hold" };
    mount({ sessions: SESSIONS, waiting: [entry], needs: [] });
    const toggle = await screen.findByRole("button", { name: /Waiting on others/ });
    expect(screen.queryAllByTestId("org-need")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
    fireEvent.click(toggle);
    expect((await screen.findByTestId("org-waiting-row")).textContent).toContain("Merge #178 into main?");
  });

  it("a question shows in Needs you with the journal's waiting entries beside it under Waiting on others, and the footer counts both", async () => {
    mount({ sessions: SESSIONS, waiting: notes(3), needs: [need()] });
    await screen.findByTestId("org-need");
    expect(needTitles()).toEqual(["Merge #178 into main?"]);
    expect(screen.getByText("Needs you · 1")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Waiting on others/ }).textContent).toBe("Waiting on others · 3");
    expect(screen.getByTestId("org-popup-summary").textContent).toBe("2 running · 1 needs you · 3 waiting · 1 failed");
  });

  it("a waiting entry nobody can close is shown nowhere: no task id, or a session that has ended; a question from that session still shows", async () => {
    const sessions = SESSIONS.map((one) => (one.key === UIM ? { ...one, state: "killed" } : one));
    mount({
      sessions,
      waiting: [waiting({ id: 1, taskId: null }), waiting({ id: 4, taskId: "T-v", sessionKey: UIM })],
      needs: [need({ sessionKey: UIM })],
    });
    await screen.findAllByTestId("org-tree-row");
    expect(screen.queryByRole("button", { name: /Waiting on others/ })).toBeNull();
    expect(screen.getAllByTestId("org-need")).toHaveLength(1);
    expect(screen.getByTestId("org-popup-summary").textContent).toBe("2 running · 1 needs you · 2 failed");
  });

  // A-1126-29 (Frank, 26 Nov 2026: "no formatting, links dont work"): the card reads the small, safe part of Markdown
  // (question-text.ts), and HTML is still only ever text.
  it("a question whose text holds HTML shows it as text; its Markdown is read, and a link the allow-list refuses stays words", async () => {
    const markup = '<img src=x onerror="alert(1)"> **Merge** [x](javascript:alert(1))';
    mount({ sessions: SESSIONS, waiting: [], needs: [need({ question: markup, context: `<b>${markup}</b>` })] });
    const card = await screen.findByTestId("org-need");
    expect(card.querySelector("img, b, a, script, [onerror]")).toBeNull();
    expect(card.querySelector("strong")?.textContent).toBe("Merge");
    expect(screen.getByTestId("org-need-context").textContent).toBe('<b><img src=x onerror="alert(1)"> Merge x</b>');
    expect(card.textContent).toContain("<img src=x onerror=");
  });
});

describe("the screen never moves under input", () => {
  const arrival = need({ id: "req-9", since: 1, question: "A newer question arrives", options: ["Yes", "No"] });

  it("a first read that arrives under the pointer shows at once: nothing is held until there is something to hold", async () => {
    mount();
    fireEvent.pointerEnter(screen.getByTestId("org-popup-body"));
    expect(await screen.findByText("Merge #178 into main?")).toBeTruthy();
  });

  it("while a text box has focus a live update waits, and the typed answer and the order stay put; on blur it applies", async () => {
    const { change } = mount();
    await screen.findByText("Merge #178 into main?");
    const box = screen.getByLabelText(/Your answer to/) as HTMLInputElement;
    act(() => box.focus());
    fireEvent.change(box, { target: { value: "Merge after the" } });
    const before = needTitles();

    change({ sessions: SESSIONS, waiting: [], needs: [arrival, need()] }, QUESTION);
    await waitFor(() => expect(screen.getByTestId("org-popup-summary").textContent).toBe("New activity, shown when you finish"), { timeout: 4000 });
    expect(needTitles()).toEqual(before);
    expect((screen.getByLabelText(/Your answer to Merge/) as HTMLInputElement).value).toBe("Merge after the");

    act(() => box.blur());
    await waitFor(() => expect(needTitles()).toEqual(["A newer question arrives", "Merge #178 into main?"]));
    expect(screen.getByTestId("org-popup-summary").textContent).toBe("2 running · 2 need you · 1 failed");
  }, 10_000);

  it("Escape in the search ends the input, so what waited applies", async () => {
    const { change } = mount();
    await screen.findByTestId("org-need");
    const search = screen.getByLabelText("Search the organisation") as HTMLInputElement;
    act(() => search.focus());
    fireEvent.change(search, { target: { value: "lint" } });
    change({ sessions: SESSIONS, waiting: [], needs: [arrival, need()] }, QUESTION);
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

    change({ sessions: [...SESSIONS, session("agent:coder:chat:two", { title: "Hawk", parentKey: UIM, depth: 4, statusLine: "Lint again" })], waiting: [], needs: [] });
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
    change({ sessions: SESSIONS, waiting: [], needs: [] }, QUESTION);
    await waitFor(() => expect(screen.getByTestId("org-popup-summary").textContent).toBe("New activity, shown when you finish"), { timeout: 4000 });
    expect(needTitles()).toEqual(["Merge #178 into main?"]);
    fireEvent.pointerLeave(body);
    await waitFor(() => expect(needTitles()).toEqual([]));
  }, 10_000);

  it("a row moved by a live update is reordered, and only once the person is done", async () => {
    // Two chats under Mai, neither running: the one heard from last comes first.
    const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
    const siblings = (arcAgo: number, uiAgo: number): World => ({
      sessions: [SESSIONS[0], { ...SESSIONS[1], parentKey: MAI, state: "done", lastActiveAt: ago(arcAgo) }, { ...SESSIONS[2], parentKey: MAI, lastActiveAt: ago(uiAgo) }],
      waiting: [],
      needs: [],
    });
    const { change } = mount(siblings(1, 2));
    await screen.findAllByTestId("org-tree-row");
    expect(treeNames()).toEqual(["Mai", "Arc manager", "UI manager"]);

    const body = screen.getByTestId("org-popup-body");
    fireEvent.pointerEnter(body);
    change(siblings(3, 1));
    await waitFor(() => expect(screen.getByTestId("org-popup-summary").textContent).toBe("New activity, shown when you finish"), { timeout: 4000 });
    expect(treeNames()).toEqual(["Mai", "Arc manager", "UI manager"]);

    fireEvent.pointerLeave(body);
    await waitFor(() => expect(treeNames()).toEqual(["Mai", "UI manager", "Arc manager"]));
  }, 10_000);
});

// Frank, 2026-11-25: recent chats only, 24 at most, and the rest behind a group that shows their number.
describe("a parent with many chats", () => {
  const crowd: World = { sessions: CROWD, waiting: [], needs: [] };
  const foldButton = () => screen.getByTestId("org-tree-fold-button") as HTMLButtonElement;
  const helpers = (order: number[]) => order.map((n) => `Helper ${n}`);

  it("shows 24 of its chats, running first then the latest, and the rest behind a row that opens them in place and folds them again", async () => {
    const { change } = mount(crowd);
    await screen.findAllByTestId("org-tree-row");
    expect(treeNames()).toEqual(["Mai", ...helpers(CROWD_ORDER.slice(0, 24))]);
    const item = screen.getByTestId("org-tree-fold");
    expect([item.getAttribute("role"), item.getAttribute("aria-level")]).toEqual(["treeitem", "2"]);
    const button = foldButton();
    // A native button, so Enter and Space work it; it says whether the group is open.
    expect([button.tagName, button.type, button.getAttribute("aria-expanded")]).toEqual(["BUTTON", "button", "false"]);
    expect(within(button).getByText("6 more chats")).toBeTruthy();
    expect(button.textContent).not.toMatch(/open/i);

    act(() => button.focus());
    fireEvent.click(button);
    await waitFor(() => expect(screen.getAllByTestId("org-tree-row")).toHaveLength(31));
    expect(treeNames()).toEqual(["Mai", ...helpers(CROWD_ORDER)]);
    // The same button, now after the whole list, still has focus.
    expect(foldButton()).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(within(button).getByText("Show fewer")).toBeTruthy();
    const rows = screen.getAllByTestId("org-tree-row");
    expect(rows[rows.length - 1].compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(mocks.openChat).not.toHaveBeenCalled();

    // A new read keeps the group open.
    change({ ...crowd, sessions: CROWD.map((s) => (s.key === helper(1) ? { ...s, statusLine: "Drafting the launch page" } : s)) });
    await screen.findByText("Drafting the launch page", undefined, { timeout: 4000 });
    expect(screen.getAllByTestId("org-tree-row")).toHaveLength(31);

    fireEvent.click(foldButton());
    await waitFor(() => expect(screen.getAllByTestId("org-tree-row")).toHaveLength(25));
    expect(foldButton().getAttribute("aria-expanded")).toBe("false");
    expect(within(foldButton()).getByText("6 more chats")).toBeTruthy();
    expect(mocks.openChat).not.toHaveBeenCalled();
  }, 10_000);

  it("the search reaches a chat its group folded away, and a click opens it", async () => {
    mount(crowd);
    await screen.findAllByTestId("org-tree-row");
    expect(treeNames()).not.toContain("Helper 23");
    fireEvent.change(screen.getByLabelText("Search the organisation"), { target: { value: "helper 23" } });
    const rows = await screen.findAllByTestId("org-search-row");
    expect(rows).toHaveLength(1);
    fireEvent.click(rows[0]);
    expect(mocks.openChat).toHaveBeenCalledWith(helper(23));
  });
});

describe("Full map", () => {
  // Frank, 23 Nov 2026, 21:34: "Full map opens the app in the side panel".
  it("closes the pop-up and opens Live arc where the person chose, the preview pane by default", async () => {
    const { onClose } = mount();
    fireEvent.click(screen.getByRole("button", { name: /open full map/i }));
    expect(onClose).toHaveBeenCalled();
    await waitFor(() => expect(mocks.openFullMap).toHaveBeenCalledTimes(1));
  });
});

