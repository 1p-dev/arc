/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMeaningStatus } from "@/gateway/chatMeaningApi";
import type { PurposeLists } from "@/gateway/modelPurposesApi";
import { kindLists, listRow } from "@/test/helpers/model-purposes";

/**
 * Admin › Memory › Search chats by meaning (`/admin/chat-meaning`), its own page since 2026-11-15
 * (private-repo/1p/plans/semantic-chat-search/sections/02-the-built-in-chat-provider.md#the-operators-switch).
 * Off by default, it says what is embedded and where it is sent. On, a progress block under the switch shows the bar,
 * the count and one status line: Embedding with the time left from the runtime's measured pace, Up to date with when
 * the last chat was embedded, or Paused with why and what to do; it is read again while the back-fill runs and the
 * page is visible. The rebuild onto another model asks first.
 */

const OPENAI = { provider: "openai", model: "text-embedding-3-small", key: "openai/text-embedding-3-small" };
const GEMINI = { provider: "google", model: "gemini-embedding-001", key: "gemini/gemini-embedding-001" };
const GEMINI_BOUND = { ...GEMINI, key: `${GEMINI.key}@768` };

const LISTS = kindLists(
  [listRow({ provider: "google", key: GEMINI.key, id: GEMINI.model, name: "Gemini Embedding" })],
  [listRow({ provider: "openai", key: OPENAI.key, id: OPENAI.model, name: "Text Embedding 3 Small" })],
);

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  },
  status: null as unknown,
  lists: null as PurposeLists | null,
  /** What a write answers: the new status, or a refusal. */
  write: null as unknown,
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));

import AdminChatMeaning from "@/pages/admin/AdminChatMeaning";
import { BUSY_POLL_MS } from "@/gateway/chatMeaningApi";
import { ADMIN_NAV } from "@/components/nav/nav-tree";

function status(overrides: Partial<ChatMeaningStatus> = {}): ChatMeaningStatus {
  return { on: false, bound: null, first: OPENAI, rebuildTo: null, serving: true, account: "API", ...overrides };
}

/** On and built on Gemini, with `embedded` of `units` done. */
function on(overrides: Partial<ChatMeaningStatus> = {}): ChatMeaningStatus {
  return status({ on: true, bound: GEMINI_BOUND, first: GEMINI, units: 8422, embedded: 256, ...overrides });
}

function calls(method: string): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);
}

async function renderPage(value: ChatMeaningStatus) {
  state.status = value;
  render(
    <MemoryRouter>
      <AdminChatMeaning />
    </MemoryRouter>,
  );
  await screen.findByRole("switch", { name: "Search chats by meaning" });
}

const progress = () => document.querySelector<HTMLElement>("[data-chat-meaning-progress]");
const stateLine = () => document.querySelector<HTMLElement>("[data-chat-meaning-state]");

beforeEach(() => {
  state.write = null;
  state.lists = LISTS;
  state.gateway.request.mockReset();
  state.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "chatMeaning.status":
        return { ok: true, payload: { status: state.status } };
      case "models.purposes":
        return { ok: true, payload: { purposes: { embedding: { lists: state.lists, providers: [] } } } };
      case "chatMeaning.set":
      case "chatMeaning.rebuild":
        return state.write ?? { ok: true, payload: { ok: true, status: { ...(state.status as object), on: params.on ?? true } } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (document as { visibilityState?: unknown }).visibilityState;
});

describe("Search chats by meaning", () => {
  it("has its own page in the Admin menu's Memory group", () => {
    const memory = ADMIN_NAV.find((node) => node.key === "admin-memory");
    expect(memory?.children?.map((node) => node.to)).toContain("/admin/chat-meaning");
  });

  it("is off until switched on, shows no progress while off, and says what is sent where", async () => {
    await renderPage(status({ bound: OPENAI, units: 40, embedded: 12 }));
    const toggle = screen.getByRole("switch", { name: "Search chats by meaning" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(progress()).toBeNull();
    const text = document.body.textContent ?? "";
    expect(text).toContain("Built on Text Embedding 3 Small (OpenAI).");
    expect(text).toContain("Only each chat's title and its summaries are sent to OpenAI");
    fireEvent.click(toggle);
    await waitFor(() => expect(calls("chatMeaning.set")).toEqual([{ on: true }]));
  });

  it("names the page that keeps the order as its menu tab does, and links there", async () => {
    await renderPage(status());
    const { OTHER_USES_TABS } = await import("@/components/settings/routing-tabs");
    const page = OTHER_USES_TABS.find((tab) => tab.key === "embeddings")!;
    expect(document.querySelector("[data-chat-meaning-bound]")?.textContent).toContain(
      `the first model on ${page.label}.`,
    );
    expect(screen.getByRole("link", { name: `Open ${page.label}` }).getAttribute("href")).toBe(page.path);
  });

  it("while embedding, shows the bar, the count and share, and the time left at the measured pace", async () => {
    await renderPage(on({ ratePerMinute: 64 }));
    expect(stateLine()?.getAttribute("data-chat-meaning-state")).toBe("embedding");
    expect(within(progress()!).getByRole("status").textContent).toBe("Embedding");
    // 8,166 left at 64 a minute is 127.6 minutes: the countdown rounds up.
    expect(stateLine()?.textContent).toContain("About 2h 8m left");
    const bar = screen.getByRole("progressbar", { name: "Chat titles and summaries embedded" });
    expect(bar.getAttribute("aria-valuetext")).toBe("256 of 8,422 embedded");
    expect(progress()?.querySelector("[data-chat-meaning-count]")?.textContent).toBe(
      "256 of 8,422 chat titles and summaries embedded",
    );
    expect(progress()?.querySelector("[data-chat-meaning-percent]")?.textContent).toBe("3%");
    expect(progress()?.textContent).toContain("Newest chats first, about 64 a minute.");
    // The model line stays.
    expect(screen.getByText("Built on Gemini Embedding (Gemini).")).toBeTruthy();
  });

  it("works the time left out only once the runtime has measured a pace", async () => {
    await renderPage(on({ embedded: 0 }));
    expect(stateLine()?.textContent).toContain("Working out the time left");
    expect(progress()?.querySelector("[data-chat-meaning-percent]")?.textContent).toBe("0%");
  });

  it("says Up to date once every chat is embedded, with when the last one was", async () => {
    const lastEmbeddedAt = new Date(Date.now() - 3 * 60_000 - 5_000).toISOString();
    await renderPage(on({ embedded: 8422, lastEmbeddedAt }));
    expect(stateLine()?.getAttribute("data-chat-meaning-state")).toBe("up-to-date");
    expect(stateLine()?.textContent).toContain("Up to date");
    expect(stateLine()?.textContent).toContain("Last chat embedded 3m ago");
    expect(progress()?.querySelector("[data-chat-meaning-percent]")?.textContent).toBe("100%");
  });

  it("says Up to date without a time when the runtime does not know it", async () => {
    await renderPage(on({ embedded: 8422 }));
    expect(stateLine()?.textContent).toContain("Every chat is embedded");
  });

  it("says Paused with the runtime's reason when the model it is built on cannot serve, and where to fix it", async () => {
    const reason =
      "The index is built on gemini-embedding-001, and Gemini is switched off on the Accounts page. Fix that on the Accounts page.";
    await renderPage(on({ serving: false, reason, account: undefined }));
    expect(stateLine()?.getAttribute("data-chat-meaning-state")).toBe("paused");
    expect(within(progress()!).getByRole("status").textContent).toBe("Paused");
    expect(progress()?.textContent).toContain(reason);
    expect(progress()?.textContent).toContain("Chat searches use words only until it can embed again.");
    expect(within(progress()!).getByRole("link", { name: "Open Accounts & Pools" }).getAttribute("href")).toBe("/admin/accounts");
    expect(stateLine()?.textContent).not.toMatch(/left/);
  });

  it("says which model is turned off, that searches use words, and the two ways on, with a way to the switch", async () => {
    await renderPage(on({ serving: false, modelOff: "turned-off", reason: "x", account: undefined, first: OPENAI, rebuildTo: OPENAI }));
    expect(progress()?.querySelector("[data-chat-meaning-paused]")?.getAttribute("data-chat-meaning-paused")).toBe("turned-off");
    const text = progress()?.textContent ?? "";
    expect(text).toContain("Gemini Embedding is turned off for Memory search, so searching by meaning is paused.");
    expect(text).toContain(
      'Chat searches use words only meanwhile. To resume, turn it back on, under "Turned off" on Memory search, or rebuild on Text Embedding 3 Small below. Everything already embedded is kept.',
    );
    expect(within(progress()!).getByRole("link", { name: /Open Memory search/ }).getAttribute("href")).toBe("/admin/routing/other/embeddings");
    expect(within(progress()!).queryByRole("link", { name: /Open Accounts/ })).toBeNull();
    const model = document.querySelector("[data-chat-meaning-model]")?.textContent ?? "";
    expect(model).toContain("Turned off for Memory search, so it isn't used now.");
    expect(model).not.toContain("It bills your");
    expect(model).toContain("Searching by meaning stays paused until you turn Gemini Embedding back on or rebuild on Text Embedding 3 Small.");
    fireEvent.click(screen.getByRole("button", { name: "Rebuild on Text Embedding 3 Small…" }));
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: "Stay paused" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("chatMeaning.rebuild")).toEqual([]);
  });

  it.each([
    {
      modelOff: "ignored" as const,
      why: "Gemini Embedding is ignored, so searching by meaning is paused.",
      until: "Chat searches use words only meanwhile. To resume, ask your main assistant to stop ignoring it",
      built: "Ignored, so it isn't used now.",
      stays: "Searching by meaning stays paused until you stop ignoring Gemini Embedding or rebuild on Text Embedding 3 Small.",
      link: false,
    },
    {
      modelOff: "turned-off-and-ignored" as const,
      why: "Gemini Embedding is turned off for Memory search and ignored, so searching by meaning is paused.",
      until:
        'Chat searches use words only meanwhile. To resume, turn it back on, under "Turned off" on Memory search, and ask your main assistant to stop ignoring it',
      built: "Turned off for Memory search and ignored, so it isn't used now.",
      stays: "Searching by meaning stays paused until you undo both or rebuild on Text Embedding 3 Small.",
      link: true,
    },
  ])("names what paused it and what undoes it: $modelOff", async ({ modelOff, why, until, built, stays, link }) => {
    const paused = { serving: false, modelOff, reason: "x", account: undefined };
    await renderPage(on({ ...paused, first: OPENAI, rebuildTo: OPENAI }));
    expect(progress()?.textContent).toContain(why);
    expect(progress()?.textContent).toContain(`${until}, or rebuild on Text Embedding 3 Small below. Everything already embedded is kept.`);
    expect(within(progress()!).queryByRole("link", { name: /Open Memory search/ }) !== null).toBe(link);
    const model = document.querySelector("[data-chat-meaning-model]")?.textContent ?? "";
    expect(model).toContain(built);
    expect(model).toContain(stays);
    cleanup();
    await renderPage(on({ ...paused, first: null }));
    expect(progress()?.textContent).toContain(`${until}. Everything already embedded is kept.`);
  });

  it("says nothing is sent while it is paused, and what is sent when it runs", async () => {
    const sent = () => document.querySelector("[data-chat-meaning-sent]")?.textContent ?? "";
    await renderPage(on({ serving: false, modelOff: "ignored", reason: "x", account: undefined }));
    expect(sent()).toContain("Nothing is sent while it is paused. When it runs, your chats stay on this instance, and only each chat's title");
    cleanup();
    await renderPage(on());
    expect(sent()).toContain("Your chats stay on this instance. Only each chat's title and its summaries are sent to");
    expect(sent()).not.toContain("Nothing is sent");
    cleanup();
    await renderPage(on({ serving: false, reason: "x", account: undefined }));
    expect(sent()).not.toContain("Nothing is sent");
  });

  it("names a turned-off model written by hand by its own id, not by its connection", async () => {
    const byHand = { provider: "ollama", model: "local-embed", key: "ollama/local-embed" };
    const row = listRow({ provider: "ollama", key: byHand.key, id: byHand.model, name: "ollama", label: "ollama" });
    const off = LISTS.off;
    LISTS.off = [row];
    try {
      await renderPage(on({ bound: byHand, serving: false, modelOff: "turned-off", reason: "x", account: undefined, first: OPENAI, rebuildTo: OPENAI }));
      expect(progress()?.textContent).toContain("local-embed is turned off for Memory search, so searching by meaning is paused.");
      expect(document.querySelector("[data-chat-meaning-bound]")?.textContent).toBe("Built on local-embed (Ollama).");
    } finally {
      LISTS.off = off;
    }
  });

  it("says nothing of a pause while the switch itself is off", async () => {
    await renderPage(on({ on: false, serving: false, modelOff: "turned-off", reason: "x", account: undefined, first: OPENAI, rebuildTo: OPENAI }));
    expect(progress()).toBeNull();
    const model = document.querySelector("[data-chat-meaning-model]")?.textContent ?? "";
    expect(model).toContain("Turned off for Memory search, so it isn't used now.");
    expect(model).not.toContain("stays paused");
  });

  it("offers no rebuild in words when no other model can serve", async () => {
    await renderPage(on({ serving: false, modelOff: "turned-off", reason: "x", account: undefined, first: null }));
    expect(progress()?.textContent).toContain('To resume, turn it back on, under "Turned off" on Memory search. Everything already embedded is kept.');
    expect(screen.queryByRole("button", { name: /^Rebuild on/ })).toBeNull();
  });

  it("says Paused with the failure when the last round failed, and that it tries again by itself", async () => {
    await renderPage(on({ problem: "Embedding failed on gemini-embedding-001: 429 Resource exhausted", ratePerMinute: 64 }));
    expect(progress()?.querySelector("[data-chat-meaning-paused]")?.getAttribute("data-chat-meaning-paused")).toBe("failed");
    expect(progress()?.textContent).toContain("429 Resource exhausted");
    expect(progress()?.textContent).toContain("It tries again by itself in about a minute. If it keeps failing, check Gemini on Accounts & Pools.");
  });

  it("says Paused when the chat index is not answering, with no bar to draw", async () => {
    await renderPage(on({ units: undefined, embedded: undefined }));
    expect(progress()?.querySelector("[data-chat-meaning-paused]")?.getAttribute("data-chat-meaning-paused")).toBe("no-index");
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(progress()?.textContent).toContain("It carries on by itself when the index is back.");
  });

  it("offers the rebuild when the first model differs, and rebuilds only after the operator confirms", async () => {
    await renderPage(on({ bound: OPENAI, first: GEMINI, rebuildTo: GEMINI, units: 3, embedded: 3 }));
    expect(screen.getByText("Your first embedding model is now Gemini Embedding.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Rebuild on Gemini Embedding…" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("embeds every chat's title and summaries again with Gemini Embedding");
    fireEvent.click(screen.getByRole("button", { name: "Keep Text Embedding 3 Small" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("chatMeaning.rebuild")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Rebuild on Gemini Embedding…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Rebuild on Gemini Embedding" }));
    await waitFor(() => expect(calls("chatMeaning.rebuild")).toEqual([{ to: GEMINI.key }]));
  });

  it("shows It bills your only when the model's row can bill", async () => {
    const modelText = () => document.querySelector("[data-chat-meaning-model]")?.textContent ?? "";
    for (const billing of ["pay_per_use", "plan_can_cost_extra"] as const) {
      state.lists = kindLists([listRow({ provider: "google", key: GEMINI.key, id: GEMINI.model, name: "Gemini Embedding", billing })]);
      await renderPage(on());
      await waitFor(() => expect(modelText()).toContain("It bills your Gemini account (API), for embeddings only."));
      cleanup();
    }
    for (const billing of ["free", "in_your_plan", "included", undefined] as const) {
      state.lists = kindLists([listRow({ provider: "google", key: GEMINI.key, id: GEMINI.model, name: "Gemini Embedding", billing })]);
      await renderPage(on());
      await waitFor(() => expect(modelText()).not.toContain("It bills your"));
      cleanup();
    }
    state.lists = kindLists([
      listRow({ provider: "google", key: GEMINI.key, id: GEMINI.model, name: "Gemini Embedding", billing: "pay_per_use" }),
    ]);
    await renderPage(on({ serving: false, modelOff: "turned-off", reason: "x", account: undefined }));
    await waitFor(() => expect(modelText()).toContain("Turned off for Memory search, so it isn't used now."));
    expect(modelText()).not.toContain("It bills your");
  });

  it("shows the runtime's words when the switch is refused, and stays where the runtime has it", async () => {
    state.write = { ok: true, payload: { ok: false, error: "No embedding provider is connected." } };
    await renderPage(status({ first: null, serving: false }));
    expect(document.querySelector("[data-chat-meaning-model]")?.textContent).toContain(
      "Connect a provider that embeds on Accounts & Pools, then switch this on.",
    );
    expect(screen.getByRole("link", { name: "Open Accounts & Pools" }).getAttribute("href")).toBe("/admin/accounts");
    fireEvent.click(screen.getByRole("switch", { name: "Search chats by meaning" }));
    expect((await screen.findByRole("alert")).textContent).toBe("No embedding provider is connected.");
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
  });
});

describe("keeping it live", () => {
  const reads = () => calls("chatMeaning.status").length;

  async function renderLive(value: ChatMeaningStatus) {
    vi.useFakeTimers();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    state.status = value;
    render(
      <MemoryRouter>
        <AdminChatMeaning />
      </MemoryRouter>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reads()).toBe(1);
  }

  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  function setVisibility(value: "visible" | "hidden") {
    Object.defineProperty(document, "visibilityState", { value, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  it("reads the status again every few seconds while embedding, and stops once every chat is embedded", async () => {
    expect(BUSY_POLL_MS).toBeGreaterThanOrEqual(10_000);
    expect(BUSY_POLL_MS).toBeLessThanOrEqual(15_000);
    await renderLive(on({ ratePerMinute: 64 }));
    await tick(BUSY_POLL_MS);
    expect(reads()).toBe(2);
    state.status = on({ embedded: 8422 });
    await tick(BUSY_POLL_MS);
    expect(reads()).toBe(3);
    expect(stateLine()?.getAttribute("data-chat-meaning-state")).toBe("up-to-date");
    await tick(BUSY_POLL_MS * 3);
    expect(reads()).toBe(3);
  });

  it("stops while the page is hidden, and reads at once when it is shown again", async () => {
    await renderLive(on({ ratePerMinute: 64 }));
    setVisibility("hidden");
    await tick(BUSY_POLL_MS * 3);
    expect(reads()).toBe(1);
    await act(async () => setVisibility("visible"));
    await tick(0);
    expect(reads()).toBe(2);
    await tick(BUSY_POLL_MS);
    expect(reads()).toBe(3);
  });

  it("does not read again while it is off, nor while it is up to date", async () => {
    await renderLive(status());
    await tick(BUSY_POLL_MS * 3);
    expect(reads()).toBe(1);
    cleanup();
    state.gateway.request.mockClear();
    await renderLive(on({ embedded: 8422 }));
    await tick(BUSY_POLL_MS * 3);
    expect(reads()).toBe(1);
  });
});
