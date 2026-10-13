/** @vitest-environment jsdom */
/**
 * A card settles into the chat without moving anything (DECISIONS 41; the operator's chat 8885b3a2 on mai, "all over
 * the place, big shift of px" as it loads: planning/ui-cards/lanes/settle.md).
 *
 * - The card chunk's download starts as the card first mounts, beside the read of its record, not after it (cause 2:
 *   the content popped into its blank place 147 to 787 ms after the thread showed).
 * - The place is held on the mount, the box the remembered height was measured on: a framed card gaining its frame
 *   with the record while the chunk loads does not grow by the frame's padding (cause 4, 36 px measured), and the
 *   place is let go in the commit the card draws.
 * - The height is remembered unrounded, at the mount's width (causes 3 and 4: 648 held under a 647.875 px card).
 *
 * Its own file on purpose: the chunk's import is held behind a gate this file opens, so the record can arrive first.
 */
import { useSyncExternalStore } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import { resetDrawnForTest } from "./arrival";
import { readCardLoad, resetCardRecordsForTest } from "./cardRecords";
import { UiCardEntry } from "./UiCardEntry";

const SESSION_KEY = "agent:main:aa:settle";
const UI_ID = "ui_settlesettlesettles";
const HEIGHTS = "aa:ui-cards:heights";

/** The chunk's import, held until a test opens it: `started` says whether anything asked for it. */
const chunk = vi.hoisted(() => {
  let open = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { started: false, gate, open: () => open() };
});
vi.mock("../host/cards-chunk", async (importOriginal) => {
  chunk.started = true;
  await chunk.gate;
  return importOriginal();
});

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:main:aa:settle", sendMessage: async () => {} }),
}));
const aui = vi.hoisted(() => ({ state: { thread: { messages: [] as unknown[], isRunning: false } } }));
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: typeof aui.state) => unknown) => useSyncExternalStore(() => () => {}, () => selector(aui.state)),
}));

/** A form: a field and the button that answers it, which the chat draws in a frame (chat/frame.ts). */
const FORM: CardSpec = {
  components: [
    { id: "root", component: "Column", children: ["name", "send"] },
    { id: "name", component: "TextField", label: "Your name", value: { path: "/name" } },
    { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
  ],
};

function record(): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: UI_ID,
    sessionKey: SESSION_KEY,
    projectId: null,
    title: "Your name",
    spec: FORM,
    data: { name: "Ada" },
    finalActions: ["send"],
    wait: true,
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
}

/** The least of a gateway the mount uses: the record, held until the test lets the read answer. */
class FakeGateway {
  status = "connected";
  error = null;
  release: () => void = () => {};
  private held = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  request = vi.fn(async (method: string) => {
    if (method !== "ui.cards.get") return { ok: true, payload: {} };
    await this.held;
    return { ok: true, payload: { card: record() } };
  });
  on() {
    return () => {};
  }
  onStatus() {
    return () => {};
  }
}

function mount(gateway: FakeGateway) {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <UiCardEntry args={{}} toolCallId="call-1" result={JSON.stringify({ uiId: UI_ID, status: "waiting" })} isRunning={false} createdAt={new Date(0)} />
    </GatewayContext.Provider>,
  );
}

const mountEl = () => document.querySelector<HTMLElement>('[data-ui-cards="mount"]')!;

/** The mount laid out at the chat's width and the card's drawn height; jsdom lays nothing out. */
const layout = { width: 720, height: 655.390625 };
function stubLayout() {
  const real = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.uiCards !== "mount") return real.call(this);
    return { x: 0, y: 0, top: 0, left: 0, width: layout.width, height: layout.height, right: layout.width, bottom: layout.height, toJSON: () => ({}) } as DOMRect;
  });
  // Only the mount is reported, as the browser does once it has laid the drawn card out.
  class MountResizeObserver {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element) {
      if (target instanceof HTMLElement && target.dataset.uiCards === "mount") queueMicrotask(() => this.callback([], this as never));
    }
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", MountResizeObserver);
}

beforeEach(() => {
  window.localStorage.clear();
  resetCardRecordsForTest();
  resetDrawnForTest();
  stubLayout();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a card settling into the chat (planning/ui-cards/lanes/settle.md)", () => {
  it("starts the chunk's download as it first mounts, holds its place on the mount at this width's height, and lets it go as it draws", async () => {
    // This browser saw the card draw at two widths; the chat is 720 px wide now.
    window.localStorage.setItem(HEIGHTS, JSON.stringify({ [`${UI_ID}@720`]: 647.875, [`${UI_ID}@348`]: 739.5625 }));
    const gateway = new FakeGateway();
    mount(gateway);

    // Cause 2: the download is asked for while the record is still being read, not after it.
    await waitFor(() => expect(chunk.started).toBe(true));
    expect(gateway.request).toHaveBeenCalledWith("ui.cards.get", expect.objectContaining({ uiId: UI_ID }));
    expect(readCardLoad(UI_ID).status).toBe("loading");

    // The place is the mount's, at the height drawn at this width, unrounded; the placeholder adds nothing to it.
    const skeleton = document.querySelector<HTMLElement>('[data-ui-cards="skeleton"]')!;
    expect(skeleton.closest('[data-ui-cards="mount"]')).toBe(mountEl());
    expect(mountEl().style.minHeight).toBe("647.875px");
    expect(skeleton.getAttribute("style")).toBeNull();
    // Out of the flow, over the place: it adds nothing to the mount's height.
    expect(skeleton.className).toBe("absolute inset-0");

    // Cause 4: the record arrives first and the form gains its frame (18 px padding each side) while the chunk loads. The
    // place is still the mount's own 647.875 px border box, padding inside it, where the placeholder's min-height grew by 36.
    await act(async () => gateway.release());
    await waitFor(() => expect(mountEl()).toHaveClass("uc-frame"));
    expect(mountEl()).toHaveAttribute("data-state", "open");
    expect(document.querySelector('[data-ui-cards="skeleton"]')).not.toBeNull();
    expect(mountEl().style.minHeight).toBe("647.875px");

    // The chunk arrives: the card draws, and the place is let go in the same commit.
    await act(async () => chunk.open());
    expect(await screen.findByRole("button", { name: "Send" }, { timeout: 15_000 })).toBeInTheDocument();
    expect(document.querySelector('[data-ui-cards="skeleton"]')).toBeNull();
    expect(mountEl().style.minHeight).toBe("");

    // Cause 3: what it drew at is remembered as drawn, unrounded, under this width; the other width's entry is kept.
    await waitFor(() => expect(JSON.parse(window.localStorage.getItem(HEIGHTS)!)).toEqual({ [`${UI_ID}@720`]: 655.390625, [`${UI_ID}@348`]: 739.5625 }));
  });

  it("holds a card never seen here at the placeholder's own height on the mount, and an entry from before the widths as it was", async () => {
    const gateway = new FakeGateway();
    const view = mount(gateway);
    expect(mountEl().style.minHeight).toBe("96px");
    expect(document.querySelector('[data-ui-cards="skeleton"]')!.getAttribute("style")).toBeNull();
    view.unmount();

    resetCardRecordsForTest();
    window.localStorage.setItem(HEIGHTS, JSON.stringify({ [UI_ID]: 412 }));
    mount(new FakeGateway());
    expect(mountEl().style.minHeight).toBe("412px");
  });

  it("draws a card whose record and chunk are both in at once, holding no place", async () => {
    window.localStorage.setItem(HEIGHTS, JSON.stringify({ [`${UI_ID}@720`]: 647.875 }));
    const gateway = new FakeGateway();
    gateway.release();
    mount(gateway);
    expect(await screen.findByRole("button", { name: "Send" }, { timeout: 15_000 })).toBeInTheDocument();
    expect(mountEl().style.minHeight).toBe("");
  });
});
