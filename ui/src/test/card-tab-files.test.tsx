/** @vitest-environment jsdom */
// A card the agent put in a tab beside the chat (`placement: "tab"`, as the email draft card always is) opens its
// files as the same card in the transcript does: PanelHost gives the tab's card mount the chat's own opener, and a
// file chip on it opens its file in a tab of its own beside the card. Drawn through the real PanelHost, card mount and
// card chunk; only the gateway, the chat's composer and the panes of other tab kinds are stand-ins.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/right-panel/FlowdownPane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/FilePreviewPane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/UrlPreviewPane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/ForgePane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/ProviderApprovalPane", () => ({ default: () => null }));
vi.mock("@/components/workspace/WorkspaceExplorer", () => ({ default: () => null }));

const SESSION_KEY = "agent:mailer:aa:draft";
const UI_ID = "ui_files0000000000001";

/** The least of a gateway the card mount reads: `ui.cards.get`, and events it subscribes to and never receives. */
const gateway = vi.hoisted(() => ({
  httpBaseUrl: "https://gateway.test",
  card: null as Record<string, unknown> | null,
  request: async (method: string) => (method === "ui.cards.get" ? { ok: true, payload: { card: gateway.card } } : { ok: true, payload: {} }),
  on: () => () => {},
  subscribe: () => () => {},
  onStatus: () => () => {},
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({ useChatComposer: () => ({ sessionKey: SESSION_KEY, sendMessage: vi.fn() }) }));
vi.mock("@assistant-ui/store", () => ({ useAuiState: (selector: (state: unknown) => unknown) => selector({ thread: { messages: [], isRunning: false } }) }));

import PanelHost from "@/components/panels/PanelHost";
import type { PanelsApi } from "@/components/panels/usePanels";
import type { PanelTab } from "@/components/panels/types";
import { resetCardRecordsForTest } from "@/components/ui-cards/chat/cardRecords";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "@/components/ui-cards/host/canon";
// The chunk the mount loads with a dynamic import, loaded with the file's imports (as UiCardEntry.test.tsx does).
import "@/components/ui-cards/host/cards-chunk";

function filesCard(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: UI_ID,
    sessionKey: SESSION_KEY,
    projectId: null,
    title: "Email to Sam",
    spec: {
      components: [
        { id: "root", component: "Column", children: ["files", "send"] },
        { id: "files", component: "ChoicePicker", label: "Attachments", displayStyle: "files", variant: "multipleSelection", options: { path: "/offered" }, value: { path: "/kept" } },
        { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
      ],
    },
    data: { offered: [{ value: "outbox/q3.pdf", label: "q3.pdf", description: "240 KB" }], kept: ["outbox/q3.pdf"] },
    finalActions: ["send"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "mailer",
    notes: null,
    createdAt: "t0",
    updatedAt: "t0",
    answeredEntryId: null,
    filesWorkspaceId: "ws-project",
    ...extra,
  };
}

const CARD_TAB: PanelTab = { id: "t1", kind: "card", title: "Email to Sam", source: { uiId: UI_ID }, openedBy: "agent", openedAt: 1 };

function panels(): PanelsApi {
  return {
    state: { tabs: [CARD_TAB], activeTabId: "t1", rev: 1 },
    loaded: true,
    activeTab: CARD_TAB,
    open: vi.fn(async () => ({ ok: true })),
    focus: vi.fn(),
    close: vi.fn(),
    saveView: vi.fn(),
    fileSaved: vi.fn(),
  };
}

beforeEach(() => {
  resetCardRecordsForTest();
  gateway.card = filesCard();
});
afterEach(cleanup);

describe("a card in a tab beside the chat", () => {
  it("opens a chip's file through the chat's own opener, as the transcript's card does", async () => {
    const onWorkspaceOpen = vi.fn();
    render(<PanelHost panels={panels()} onWorkspaceOpen={onWorkspaceOpen} />);
    fireEvent.click(await screen.findByRole("button", { name: "q3.pdf 240 KB" }));
    expect(onWorkspaceOpen).toHaveBeenCalledWith({ workspaceId: "ws-project", path: "outbox/q3.pdf", preview: "standard" });
  });

  it("opens the file as a tab of its own beside the card when the host is given no opener", async () => {
    const api = panels();
    render(<PanelHost panels={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "q3.pdf 240 KB" }));
    expect(api.open).toHaveBeenCalledWith({ kind: "file", title: "q3.pdf", source: { workspaceId: "ws-project", path: "outbox/q3.pdf" } });
  });

  it("draws the names with no press when the card's workspace is unknown", async () => {
    gateway.card = filesCard({ filesWorkspaceId: undefined });
    render(<PanelHost panels={panels()} onWorkspaceOpen={vi.fn()} />);
    expect(await screen.findByRole("button", { name: "Remove q3.pdf" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "q3.pdf 240 KB" })).toBeNull();
  });
});
