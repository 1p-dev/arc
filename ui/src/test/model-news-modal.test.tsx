/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Context } from "react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as gatewayHooks from "@/gateway/hooks";
import { patchCachedUiPrefs } from "@/gateway/uiPrefsCache";
import type { GatewayClient } from "@/gateway/client";

/**
 * The model news modal, against the operator's rulings: the catalogue's news
 * shows once per revision, once per OPERATOR rather than per browser (the
 * operator uses several devices), and its footer says "click here" beside the
 * standard Update routing button. Since news history, every item published
 * after the operator's mark shows, newest first, so an instance that jumped
 * several revisions misses none, and one "Got it" marks the current revision.
 *
 * The gateway is faked as one server-side ui.prefs store shared by any number
 * of clients, so a second tab and a reload are real: a reload is a fresh
 * client on the same store, and a write on one client is echoed to every
 * client as `ui.prefs.updated`, as the gateway does. Each rendered tab gets its
 * own client through a context, so two tabs on one page never share one.
 */

const SEEN_KEY = "modelNews.seenRevision";

const mocks = vi.hoisted(() => ({
  openWithPrompt: vi.fn(),
}));

vi.mock("@/gateway/hooks", async () => {
  const { createContext, useContext } = await import("react");
  const TabGateway = createContext<unknown>(null);
  return {
    TabGateway,
    useGateway: () => useContext(TabGateway),
    useGatewayStatus: () => ({ status: "connected", error: null }),
  };
});

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({
    openWithPrompt: mocks.openWithPrompt,
    activeDefinition: { id: "home", prompts: [] },
  }),
}));

import ModelNewsModal from "@/components/ModelNewsModal";
import { BootstrapOnboardedContext } from "@/contexts/BootstrapOnboardedContext";
import { NEWS_RECHECK_MS } from "@/lib/modelNews";

const TabGateway = (gatewayHooks as unknown as { TabGateway: Context<unknown> }).TabGateway;

type Listener = (payload: unknown) => void;
type NewsItem = { revision: number; text: string };
type Catalogue = { revision: number; news: string | null; newsHistory?: NewsItem[] };

/** What the runtime's curatedCatalogueNewsSince answers, so the fake gateway answers the same. */
function itemsSince(catalogue: Catalogue, since: number): NewsItem[] {
  const history = catalogue.newsHistory ?? [];
  const items =
    catalogue.news !== null && !history.some((item) => item.revision === catalogue.revision)
      ? [{ revision: catalogue.revision, text: catalogue.news }, ...history]
      : history;
  return items
    .filter((item) => item.revision > since)
    .sort((a, b) => b.revision - a.revision)
    .slice(0, 3);
}

/**
 * One gateway's server side: the catalogue's news and the ui.prefs store. The
 * catalogue object is read on every `models.news`, so a test that changes it
 * is the catalogue refreshing to a new revision.
 */
function fakeServer(catalogue: Catalogue, seen?: number) {
  const prefs: Record<string, unknown> = seen === undefined ? {} : { [SEEN_KEY]: seen };
  const clients: Array<Map<string, Set<Listener>>> = [];
  const writes: Array<Record<string, unknown>> = [];

  /** A client connection, as one browser tab holds it. */
  function client() {
    const listeners = new Map<string, Set<Listener>>();
    clients.push(listeners);
    const gateway = {
      status: "connected",
      request: vi.fn(async (method: string, params?: { prefs?: Record<string, unknown>; since?: number }) => {
        if (method === "models.news") {
          const { revision, news } = catalogue;
          return { ok: true, payload: { revision, news, items: itemsSince(catalogue, params?.since ?? 0) } };
        }
        if (method === "ui.prefs.get") return { ok: true, payload: { prefs: { ...prefs } } };
        if (method === "ui.prefs.set") {
          const patch = params?.prefs ?? {};
          writes.push(patch);
          Object.assign(prefs, patch);
          for (const each of clients) {
            for (const handler of each.get("ui.prefs.updated") ?? []) handler({ prefs: patch });
          }
          return { ok: true, payload: { prefs: { ...prefs } } };
        }
        return { ok: false };
      }),
      on: (event: string, handler: Listener) => {
        const set = listeners.get(event) ?? new Set<Listener>();
        set.add(handler);
        listeners.set(event, set);
        return () => set.delete(handler);
      },
    };
    return gateway as unknown as GatewayClient & { request: typeof gateway.request };
  }

  return { client, prefs, writes };
}

type Tab = ReturnType<ReturnType<typeof fakeServer>["client"]>;

/** One browser tab on the home page, on its own client. */
function renderTab(gateway: Tab) {
  return render(
    <TabGateway.Provider value={gateway}>
      {/* The home page sits inside the router, and the news may link into the app. */}
      <MemoryRouter>
        <ModelNewsModal />
      </MemoryRouter>
    </TabGateway.Provider>,
  );
}

/**
 * Wait until the tab's news check has been ANSWERED and applied, so an
 * assertion that nothing shows is about the answer, not about a check that
 * has not come back yet.
 */
async function settle(tab: Tab) {
  await waitFor(() => expect(tab.request).toHaveBeenCalledWith("ui.prefs.get", {}));
  await waitFor(() => expect(tab.request).toHaveBeenCalledWith("models.news", expect.anything()));
  await act(async () => {
    await Promise.all(tab.request.mock.results.map((result) => result.value));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const NEWS = "**Two new models** are in the catalogue.\n\n- one\n- two";
const dialog = () => screen.queryByRole("dialog", { name: "Model updates" });

// The dialog is its own chunk, loaded the first time there is news (ModelNewsModal.tsx). Its first import transforms
// the chat's whole Markdown stack, which outlasted findByRole's second on a runner; these tests are about the news, so
// the module is in hand before they start.
beforeAll(async () => {
  await import("@/components/ModelNewsDialog");
});

beforeEach(() => {
  mocks.openWithPrompt.mockReset();
});
afterEach(cleanup);

describe("the four cases the operator asked to see", () => {
  it("case 1: shows this revision's news once, and records it on the gateway when dismissed", async () => {
    const server = fakeServer({ revision: 102, news: NEWS }, 101);
    renderTab(server.client());

    expect(await screen.findByRole("dialog", { name: "Model updates" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));

    expect(dialog()).not.toBeInTheDocument();
    await waitFor(() => expect(server.writes).toEqual([{ [SEEN_KEY]: 102 }]));
    expect(server.prefs[SEEN_KEY]).toBe(102);
  });

  it("case 2: not again after a reload, nor on another device", async () => {
    const server = fakeServer({ revision: 102, news: NEWS }, 101);
    renderTab(server.client());
    fireEvent.click(await screen.findByRole("button", { name: "Got it" }));
    await waitFor(() => expect(server.writes).toHaveLength(1));
    cleanup();

    // A reload is a fresh connection from the same browser; another device is
    // one from elsewhere. Both read the operator's mark from the gateway.
    for (const visit of ["reload", "another device"]) {
      const tab = server.client();
      renderTab(tab);
      await settle(tab);
      expect(dialog(), visit).not.toBeInTheDocument();
      cleanup();
    }
    expect(server.writes).toHaveLength(1);
  });

  it("case 3: closes on a second open tab through ui.prefs.updated, which writes nothing itself", async () => {
    const server = fakeServer({ revision: 102, news: NEWS }, 101);
    const first = server.client();
    const second = server.client();

    const secondTab = renderTab(second);
    expect(await secondTab.findByRole("dialog", { name: "Model updates" })).toBeInTheDocument();
    renderTab(first);
    await waitFor(() => expect(first.request).toHaveBeenCalledWith("ui.prefs.get", {}));
    // Two tabs, two open dialogs; the one mounted last is the one on top.
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Got it" }).length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByRole("button", { name: "Got it" })[0]);

    await waitFor(() => expect(screen.queryAllByRole("dialog", { hidden: true })).toHaveLength(0));
    expect(server.writes).toEqual([{ [SEEN_KEY]: 102 }]);
    expect(second.request).not.toHaveBeenCalledWith("ui.prefs.set", expect.anything());
  });

  it("case 4: shows again for the next revision, over the mark the last one left", async () => {
    const catalogue: Catalogue = { revision: 102, news: NEWS };
    const server = fakeServer(catalogue, 101);
    renderTab(server.client());
    fireEvent.click(await screen.findByRole("button", { name: "Got it" }));
    await waitFor(() => expect(server.prefs[SEEN_KEY]).toBe(102));
    cleanup();

    // The catalogue refreshes to a revision with news of its own.
    catalogue.revision = 103;
    catalogue.news = "**Revision 103.** Something new.";
    renderTab(server.client());

    expect(await screen.findByRole("dialog", { name: "Model updates" })).toBeInTheDocument();
    expect(screen.getByText("Revision 103.")).toBeInTheDocument();
    // The old mark stands until this one is dismissed.
    expect(server.prefs[SEEN_KEY]).toBe(102);
  });
});

describe("news history: every item since the operator's mark", () => {
  const item = (revision: number): NewsItem => ({ revision, text: `**Revision ${revision}.** Its news.` });

  it("asks for the items after the operator's mark, and shows them newest first in one modal", async () => {
    const server = fakeServer({ revision: 106, news: null, newsHistory: [item(104), item(103), item(101)] }, 102);
    const tab = server.client();
    renderTab(tab);

    await screen.findByRole("dialog", { name: "Model updates" });
    expect(tab.request).toHaveBeenCalledWith("models.news", { since: 102 });
    const shown = [...document.querySelectorAll<HTMLElement>("[data-model-news-item]")].map(
      (section) => section.dataset.modelNewsItem,
    );
    expect(shown).toEqual(["104", "103"]);
    expect(screen.getByText("Revision 104.")).toBeInTheDocument();
    expect(screen.queryByText("Revision 101.")).not.toBeInTheDocument();
  });

  it("marks the CURRENT revision seen with its one Got it, not the newest item's", async () => {
    const server = fakeServer({ revision: 106, news: null, newsHistory: [item(104), item(103)] }, 102);
    renderTab(server.client());

    fireEvent.click(await screen.findByRole("button", { name: "Got it" }));
    await waitFor(() => expect(server.writes).toEqual([{ [SEEN_KEY]: 106 }]));
  });

  it("counts the current revision's news with the history, and asks from nothing for an operator never shown any", async () => {
    const server = fakeServer({ revision: 106, news: item(106).text, newsHistory: [item(104)] });
    const tab = server.client();
    renderTab(tab);

    await screen.findByRole("dialog", { name: "Model updates" });
    expect(tab.request).toHaveBeenCalledWith("models.news", { since: 0 });
    const shown = [...document.querySelectorAll<HTMLElement>("[data-model-news-item]")].map(
      (section) => section.dataset.modelNewsItem,
    );
    expect(shown).toEqual(["106", "104"]);
  });

  it("shows nothing when every item is at or below the mark", async () => {
    const server = fakeServer({ revision: 106, news: null, newsHistory: [item(104), item(103)] }, 104);
    const tab = server.client();
    renderTab(tab);

    await settle(tab);
    expect(dialog()).not.toBeInTheDocument();
  });
});

describe("the model news modal", () => {
  it("renders the news as Markdown, with 'click here' beside the Update routing button", async () => {
    const server = fakeServer({ revision: 102, news: NEWS }, 101);
    renderTab(server.client());

    await screen.findByRole("dialog", { name: "Model updates" });
    expect(screen.getByText("Two new models").tagName).toBe("STRONG");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText(/click here/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Update routing/ })).toBeInTheDocument();
  });

  it("renders links as the UI's other Markdown does, and a followed link counts as read", async () => {
    const server = fakeServer(
      { revision: 102, news: "See [the models page](/admin/models) and [the notes](https://example.test/notes)." },
      101,
    );
    renderTab(server.client());

    const external = await screen.findByRole("link", { name: "the notes" });
    expect(external).toHaveAttribute("href", "https://example.test/notes");
    expect(external).toHaveAttribute("target", "_blank");
    expect(external).toHaveAttribute("rel", "noopener noreferrer");
    const inApp = screen.getByRole("link", { name: "the models page" });
    expect(inApp).toHaveAttribute("href", "/admin/models");
    expect(inApp).not.toHaveAttribute("target");

    fireEvent.click(inApp);
    await waitFor(() => expect(server.writes).toEqual([{ [SEEN_KEY]: 102 }]));
  });

  it("shows nothing when the revision carries no news", async () => {
    const server = fakeServer({ revision: 102, news: null });
    const tab = server.client();
    renderTab(tab);

    await settle(tab);
    expect(dialog()).not.toBeInTheDocument();
  });

  it("records it seen when closed any other way, such as Escape", async () => {
    const server = fakeServer({ revision: 102, news: NEWS });
    renderTab(server.client());
    const modal = await screen.findByRole("dialog");

    // Radix only takes Escape once the dialog's dismissable layer is live: its
    // document listener and its place as the top layer are both set in effects
    // that run after the dialog is already in the DOM, so a press as soon as
    // findByRole returns can land before them and is ignored (the v0.3.266
    // battery flake). An ignored press changes nothing, and a live one closes
    // the news and writes the mark synchronously (markSeen calls ui.prefs.set
    // before its first await). So press until the write is there: the loop
    // ends on the write itself, after exactly one press that counts, not on a
    // timer.
    await waitFor(
      () => {
        if (server.writes.length === 0) fireEvent.keyDown(modal, { key: "Escape" });
        expect(server.writes).toEqual([{ [SEEN_KEY]: 102 }]);
      },
      { timeout: 5000 },
    );
    await waitFor(() => expect(dialog()).not.toBeInTheDocument());
  });

  it("never lowers the mark another device has raised", async () => {
    const server = fakeServer({ revision: 102, news: NEWS }, 101);
    const tab = server.client();
    renderTab(tab);
    await screen.findByRole("dialog");

    // Another listener adopted a higher mark into this client's cache.
    patchCachedUiPrefs(tab, { [SEEN_KEY]: 105 });
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));

    await waitFor(() => expect(server.writes).toEqual([{ [SEEN_KEY]: 105 }]));
  });

  it("opens the assistant on routing from the footer, and closes the news as seen", async () => {
    const server = fakeServer({ revision: 102, news: NEWS }, 101);
    renderTab(server.client());

    fireEvent.click(await screen.findByRole("button", { name: /Update routing/ }));

    expect(mocks.openWithPrompt).toHaveBeenCalledTimes(1);
    expect(String(mocks.openWithPrompt.mock.calls[0][0])).toContain("update my model routing");
    await waitFor(() => expect(server.writes).toEqual([{ [SEEN_KEY]: 102 }]));
    expect(dialog()).not.toBeInTheDocument();
  });

  it("shows the news in a browser that has never stored anything", async () => {
    window.localStorage.clear();
    const server = fakeServer({ revision: 102, news: NEWS }, 101);
    renderTab(server.client());

    expect(await screen.findByRole("dialog", { name: "Model updates" })).toBeInTheDocument();
  });

  it("shows the news to somebody who never closed the old welcome window", async () => {
    // A browser in use, with nothing stored to say that window was ever closed.
    window.localStorage.clear();
    window.localStorage.setItem("aa-theme", "dark");
    expect(Object.keys(window.localStorage).some((key) => key.includes("announcement"))).toBe(false);
    const server = fakeServer({ revision: 102, news: NEWS }, 101);
    renderTab(server.client());

    expect(await screen.findByRole("dialog", { name: "Model updates" })).toBeInTheDocument();
  });

  it("stays closed and makes no requests before onboarding is confirmed, then checks once confirmed", async () => {
    const server = fakeServer({ revision: 102, news: NEWS });
    const tab = server.client();
    const view = render(
      <BootstrapOnboardedContext.Provider value={false}>
        <TabGateway.Provider value={tab}>
          <MemoryRouter initialEntries={["/admin/backups/restore"]}>
            <ModelNewsModal />
          </MemoryRouter>
        </TabGateway.Provider>
      </BootstrapOnboardedContext.Provider>,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(dialog()).not.toBeInTheDocument();
    expect(tab.request).not.toHaveBeenCalled();
    expect(server.writes).toEqual([]);

    view.rerender(
      <BootstrapOnboardedContext.Provider value={true}>
        <TabGateway.Provider value={tab}>
          <MemoryRouter initialEntries={["/admin/backups/restore"]}>
            <ModelNewsModal />
          </MemoryRouter>
        </TabGateway.Provider>
      </BootstrapOnboardedContext.Provider>,
    );

    expect(await screen.findByRole("dialog", { name: "Model updates" })).toBeInTheDocument();
    expect(tab.request).toHaveBeenCalledWith("models.news", { since: 0 });
  });
});

describe("news that arrives while the app is open", () => {
  /** One tab whose page can change, as moving around the app does. */
  function renderTabWithPages(gateway: Tab) {
    function GoTo({ to }: { to: string }) {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate(to)}>
          {`open ${to}`}
        </button>
      );
    }
    return render(
      <TabGateway.Provider value={gateway}>
        <MemoryRouter initialEntries={["/"]}>
          <GoTo to="/agents" />
          <GoTo to="/activity" />
          <ModelNewsModal />
        </MemoryRouter>
      </TabGateway.Provider>,
    );
  }
  const newsChecks = (tab: Tab) => tab.request.mock.calls.filter(([method]) => method === "models.news").length;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it(`shows on the next page opened once ${NEWS_RECHECK_MS / 1000} s have passed, not on one opened sooner`, async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const catalogue: Catalogue = { revision: 101, news: null };
    const server = fakeServer(catalogue, 101);
    const tab = server.client();
    renderTabWithPages(tab);
    await settle(tab);
    expect(dialog()).not.toBeInTheDocument();
    expect(newsChecks(tab)).toBe(1);

    // The catalogue refreshes to a revision with news while the app is open.
    catalogue.revision = 102;
    catalogue.news = NEWS;

    // A page opened soon after the last check does not ask again.
    now += NEWS_RECHECK_MS - 1;
    fireEvent.click(screen.getByRole("button", { name: "open /agents" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(newsChecks(tab)).toBe(1);
    expect(dialog()).not.toBeInTheDocument();

    // The next page after the interval does, and the news shows there.
    now += 2;
    fireEvent.click(screen.getByRole("button", { name: "open /activity" }));
    await waitFor(() => expect(dialog()).toBeInTheDocument());
    expect(newsChecks(tab)).toBe(2);
  });

  it("does not ask again the moment the news is closed, so a check cannot race the seen write", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const server = fakeServer({ revision: 102, news: NEWS }, 101);
    const tab = server.client();
    renderTabWithPages(tab);
    await waitFor(() => expect(dialog()).toBeInTheDocument());

    now += NEWS_RECHECK_MS * 2;
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    await waitFor(() => expect(dialog()).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "open /agents" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(newsChecks(tab)).toBe(1);
    expect(server.writes).toEqual([{ [SEEN_KEY]: 102 }]);
  });
});

describe("a lot of news scrolls, and only the news", () => {
  // Operator, 2026-09-24: "make the new modal scrollable for when a lot of news
  // is included, make the scroll bars subtle and fade in / out". The fade itself
  // is ScrollArea's (scroll-area-fade.test.tsx); this pins that the modal uses
  // it, around the news and nothing else.
  const LONG = (revision: number) =>
    `## News of revision ${revision}\n\n${Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1} of a long item.`).join("\n\n")}`;
  const history = [119, 118, 117].map((revision) => ({ revision, text: LONG(revision) }));

  async function openLongNews() {
    const server = fakeServer({ revision: 119, news: history[0].text, newsHistory: history }, 110);
    renderTab(server.client());
    await screen.findByRole("dialog", { name: "Model updates" });
    return server;
  }

  it("puts every item in one labelled, keyboard-scrollable region, capped to fit the window", async () => {
    await openLongNews();

    const region = screen.getByRole("region", { name: "Model news" });
    expect(region).toHaveAttribute("data-radix-scroll-area-viewport");
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region.className).toContain("max-h-[min(70vh,calc(100dvh-16rem))]");
    const items = [...region.querySelectorAll("[data-model-news-item]")].map((el) => el.getAttribute("data-model-news-item"));
    expect(items).toEqual(["119", "118", "117"]);
  });

  it("keeps the title and every footer control outside the scrolling region", async () => {
    await openLongNews();

    const region = screen.getByRole("region", { name: "Model news" });
    const outside = [
      screen.getByRole("heading", { name: "Model updates" }),
      screen.getByText(/click here/),
      screen.getByRole("button", { name: /Update routing/ }),
      screen.getByRole("button", { name: "Got it" }),
    ];
    for (const element of outside) expect(region.contains(element)).toBe(false);
  });

  it("uses the fading scrollbar: scrolling the news marks its area as scrolling", async () => {
    await openLongNews();

    const region = screen.getByRole("region", { name: "Model news" });
    const area = region.parentElement!;
    expect(area.className).toContain("group/scroll");
    expect(area).not.toHaveAttribute("data-scrolling");
    fireEvent.scroll(region);
    expect(area).toHaveAttribute("data-scrolling");
  });
});
