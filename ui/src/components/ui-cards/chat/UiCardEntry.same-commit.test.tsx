/** @vitest-environment jsdom */
/**
 * Once the card chunk is in, a card draws in the commit its record arrives (planning/ui-cards/lanes/settle.md, cause
 * 2). The surface was a `React.lazy` view: its first render suspended even with the module in the browser's cache,
 * so the record's commit drew the placeholder again and the card waited for a Suspense retry, a task (and on a busy
 * page a painted frame) later.
 *
 * Its own file on purpose: the page must not have drawn a card yet, so nothing on it has rendered the surface before.
 */
import { useSyncExternalStore } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord } from "../host/cardRecord";
import { UiCardEntry } from "./UiCardEntry";

const SESSION_KEY = "agent:main:aa:same-commit";
const UI_ID = "ui_samecommitsamecommi";

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:main:aa:same-commit", sendMessage: async () => {} }),
}));
const aui = vi.hoisted(() => ({ state: { thread: { messages: [] as unknown[], isRunning: false } } }));
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: typeof aui.state) => unknown) => useSyncExternalStore(() => () => {}, () => selector(aui.state)),
}));

const RECORD: CardRecord = {
  version: A2UI_VERSION,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  uiId: UI_ID,
  sessionKey: SESSION_KEY,
  projectId: null,
  title: "Shortlist",
  spec: {
    components: [
      { id: "root", component: "Column", children: ["intro", "facts"] },
      { id: "intro", component: "Text", text: "Neither ships with 32 GB." },
      { id: "facts", component: "FactList", facts: [{ label: "Graphics", value: "RTX 5060 Ti" }] },
    ],
  },
  data: {},
  finalActions: [],
  wait: false,
  round: 1,
  revision: 1,
  state: "open",
  allowedSenders: null,
  chatPending: false,
  ownerAgentId: null,
  notes: null,
  createdAt: "2026-10-13T00:00:00.000Z",
  updatedAt: "2026-10-13T00:00:00.000Z",
  answeredEntryId: null,
};

afterEach(cleanup);

describe("a card whose chunk is in", () => {
  it("draws in the commit its record arrives, with no placeholder put back in between", async () => {
    // The chunk is in the browser, as the page's first card left it.
    await import("../host/cards-chunk");
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gateway = {
      status: "connected",
      error: null,
      request: vi.fn(async (method: string) => {
        if (method !== "ui.cards.get") return { ok: true, payload: {} };
        await held;
        return { ok: true, payload: { card: RECORD } };
      }),
      on: () => () => {},
      onStatus: () => () => {},
    };
    render(
      <GatewayContext.Provider value={gateway as never}>
        <UiCardEntry args={{}} toolCallId="call-1" result={JSON.stringify({ uiId: UI_ID, status: "shown" })} isRunning={false} createdAt={new Date(0)} />
      </GatewayContext.Provider>,
    );
    // The mount's own ask for the chunk settles against the module already in.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.querySelector('[data-ui-cards="skeleton"]')).not.toBeNull();

    // Every placeholder put into the page from here on.
    let placeholders = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof HTMLElement && (node.matches('[data-ui-cards="skeleton"]') || node.querySelector('[data-ui-cards="skeleton"]'))) placeholders += 1;
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    await act(async () => release());
    expect(await screen.findByText("Neither ships with 32 GB.")).toBeInTheDocument();
    observer.disconnect();

    expect(placeholders).toBe(0);
    expect(document.querySelector('[data-ui-cards="skeleton"]')).toBeNull();
  });
});
