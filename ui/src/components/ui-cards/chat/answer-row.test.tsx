/** @vitest-environment jsdom */
// The row a card press leaves in the chat takes its final size from the first frame it is drawn (lane
// cards-answer-jump). The browser draws the press at once as its own preview row (useChatSync's optimistic row) and the
// runtime's durable row, carrying the marker, takes its place about half a second later. The preview drew as the
// operator's text bubble ("Pick a hosting plan: choose / selection: business" under the operator's name, 136 px on mai)
// and the durable row as the one-line answer chip (36 px), so a thread at its bottom dropped by the difference, 99 px.
// Here the preview row, through the real converter and the real UserMessage, draws the same chip as the durable row,
// for an answer, a reopen and an answer carrying a secret (two answers, so a receipt). Mocks follow ui-response-registration.test.tsx.
import type { ReactNode } from "react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOptimisticUserMessage } from "@/hooks/useChatSync";
import { convertToThreadMessages, mapRawChatMessages, type RawChatMessage } from "@/lib/message-converter";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord } from "../host/cardRecord";
import type { UiResponseEnvelope } from "../host/uiResponse";
import { ensureCardRecord, resetCardRecordsForTest } from "./cardRecords";
import { pressPreviewText } from "./preview";

const testState = vi.hoisted(() => ({ message: null as Record<string, unknown> | null }));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div data-message-root>{children}</div>,
    Content: () => <div data-operator-text />,
  },
  useMessage: () => testState.message,
}));
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { messages: unknown[]; isRunning: boolean } }) => unknown) => selector({ thread: { messages: [], isRunning: false } }),
}));
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "Operator", initials: "O", cardPath: "/manage/contacts", ready: true }),
}));
vi.mock("@/hooks/useJobAttentionState", () => ({ useJobAttentionState: () => null, shouldSuppressTaskEvent: () => false }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "main", identity: { name: "Mai" } }] }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ httpBaseUrl: "https://example.test" }) }));
vi.mock("@/components/chat/SubagentInline", () => ({ SubagentInlineTranscript: () => null }));

import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";

const ID = "ui_abcdefghijklmnopqrst";
const SESSION = "agent:main:aa:test";

// The one-tap recipe as Mai drew it on mai, plus a secret field for the vault case.
const record: CardRecord = {
  version: A2UI_VERSION,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  uiId: ID,
  sessionKey: SESSION,
  projectId: null,
  title: "Pick a hosting plan",
  summary: "Monthly, cancel any time.",
  spec: {
    components: [
      { id: "root", component: "Column", children: ["plans", "key"] },
      { id: "plans", component: "ChoiceCards", options: { path: "/options" }, value: { path: "/selection" }, action: { event: { name: "choose" } }, autoSubmit: true, variant: "mutuallyExclusive" },
      { id: "key", component: "VaultField", label: "API key", value: { path: "/__vault/apiKey" } },
    ],
  },
  data: { options: [{ value: "starter", title: "Starter" }, { value: "pro", title: "Pro" }, { value: "business", title: "Business" }] },
  finalActions: ["choose"],
  wait: true,
  round: 1,
  revision: 1,
  state: "open",
  allowedSenders: null,
  chatPending: false,
  ownerAgentId: null,
  notes: null,
  createdAt: "2026-10-09T00:00:00.000Z",
  updatedAt: "2026-10-09T00:00:00.000Z",
  answeredEntryId: null,
};
const gateway = { request: vi.fn(async () => ({ ok: true, payload: { card: record } })) };

/** The press as UiCardEntry sends it: the preview text and the envelope. */
function press(action: string, values?: Record<string, unknown>, key = "press-1") {
  const envelope: UiResponseEnvelope = { uiId: ID, round: 1, revision: 1, action, ...(values ? { values } : {}), idempotencyKey: key };
  const preview = pressPreviewText(record.title, action, values);
  return { envelope, preview };
}

/**
 * A user row as the runtime's history hands it on, through the real converter: the composed text, the press key and,
 * on the runtime's own answer row, the press stamp the doors wrote (`__playerOne.uiResponse`).
 */
function wireRow(content: string, key: string, stamp?: Record<string, unknown>): RawChatMessage {
  const [row] = mapRawChatMessages([{ role: "user", content, timestamp: "2026-10-09T00:00:01Z", __playerOne: { seq: 9, clientMessageId: key, ...(stamp ? { uiResponse: stamp } : {}) } }]);
  return row;
}

/** The runtime's durable row for the same press (runtime/src/ui-cards/compose.ts), stamped with the press. */
function durable(text: string, body: Record<string, unknown>, key = "press-1"): RawChatMessage {
  const stamp = { uiId: ID, action: body.action, round: body.round, revision: body.revision };
  return wireRow(`${text}\n\n<!-- ui_response:${ID} ${JSON.stringify(body)} -->`, key, stamp);
}

/** The row as the thread draws it: the real converter, then the real UserMessage. */
function draw(raw: RawChatMessage) {
  const [message] = convertToThreadMessages([raw]);
  testState.message = message as unknown as Record<string, unknown>;
  const view = render(<UserMessage />);
  return { message, view };
}

async function chip(): Promise<HTMLElement> {
  let found: HTMLElement | null = null;
  await waitFor(() => {
    found = document.querySelector('[data-ui-cards="response"]');
    expect(found).not.toBeNull();
  });
  return found as unknown as HTMLElement;
}

beforeEach(() => {
  resetCardRecordsForTest();
  ensureCardRecord(gateway, ID, SESSION);
});
afterEach(cleanup);

describe("the row a card press leaves in the chat", () => {
  it("draws the browser's preview of an answer as the answer chip, the same chip the runtime's row draws", async () => {
    const { envelope, preview } = press("choose", { selection: "business" });
    draw(buildOptimisticUserMessage("press-1", preview, undefined, envelope));
    const first = await chip();
    await waitFor(() => expect(first.textContent).toBe("Pick a hosting plan: Business"));
    // Not the operator's bubble: no text bubble beside it, none of the preview's raw lines.
    expect(document.querySelector("[data-operator-text]")).toBeNull();
    expect(document.body.textContent).not.toContain("selection: business");
    const drawnFirst = first.outerHTML;
    cleanup();

    draw(durable(preview, { action: "choose", round: 1, revision: 1, values: { selection: "business" } }));
    const settled = await chip();
    expect(settled.outerHTML).toBe(drawnFirst);
  });

  it("carries the press on the preview row's metadata, never its idempotency key", () => {
    const { envelope, preview } = press("choose", { selection: "pro" });
    const { message } = draw(buildOptimisticUserMessage("press-1", preview, undefined, envelope));
    expect((message.metadata?.custom as Record<string, unknown>).uiResponse).toEqual({ uiId: ID, action: "choose", round: 1, revision: 1, values: { selection: "pro" } });
  });

  it("draws a reopen's preview as the withdrawn chip from the first frame", async () => {
    const { envelope, preview } = press("reopen", undefined, "press-2");
    draw(buildOptimisticUserMessage("press-2", preview, undefined, envelope));
    const first = await chip();
    expect(first).toHaveAttribute("data-kind", "withdrawn");
    const drawnFirst = first.outerHTML;
    cleanup();
    draw(durable(preview, { action: "reopen", round: 1, revision: 1, values: {} }, "press-2"));
    expect((await chip()).outerHTML).toBe(drawnFirst);
  });

  it("reads a secret as 'Saved to vault' on the preview, where the press carries the vault ticket, as the runtime's row does with its reference", async () => {
    // The preview's values hold the ticket id under the field's key; the runtime's row the vault reference.
    const { preview } = press("choose", { selection: "pro" }, "press-3");
    const envelope: UiResponseEnvelope = { uiId: ID, round: 1, revision: 1, action: "choose", values: { selection: "pro", "__vault/apiKey": "tkt_0123456789abcdef" }, idempotencyKey: "press-3" };
    draw(buildOptimisticUserMessage("press-3", preview, undefined, envelope));
    const first = await chip();
    // Two answers: the receipt, the card's title over a line per field.
    const lines = () => [...first.querySelectorAll(".uc-response-field")].map((field) => field.textContent);
    await waitFor(() => expect(lines()).toEqual(["Pro", "API key: Saved to vault"]));
    expect(first).toHaveAttribute("data-layout", "receipt");
    expect(first.querySelector(".uc-response-title")?.textContent).toBe("Pick a hosting plan");
    expect(document.body.textContent).not.toContain("tkt_");
    const drawnFirst = first.outerHTML;
    cleanup();
    draw(durable(preview, { action: "choose", round: 1, revision: 1, values: { selection: "pro", "__vault/apiKey": { source: "vault", provider: "player-one", id: "item-1" } } }, "press-3"));
    expect((await chip()).outerHTML).toBe(drawnFirst);
  });

  // Security review of lane card-rulings, note 4 (2026-10-20): a marker anyone can type, a visitor in a public chat
  // included, is words. Only the runtime's stamped answer row draws as an answered card.
  it("draws a typed message carrying a well-formed marker as the words it is, and the stamped answer row as its receipt", async () => {
    const body = { action: "choose", round: 1, revision: 1, values: { selection: "pro", "__vault/apiKey": { source: "vault", provider: "player-one", id: "item-1" } } };
    const content = `Pick a hosting plan: choose\nselection: pro\n\n<!-- ui_response:${ID} ${JSON.stringify(body)} -->`;
    draw(wireRow(content, "typed-1"));
    expect(document.querySelector("[data-operator-text]")).not.toBeNull();
    expect(document.querySelector('[data-ui-cards="response"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Saved to vault");
    cleanup();
    draw(durable("Pick a hosting plan: choose\nselection: pro", body, "press-9"));
    expect((await chip()).textContent).toContain("Saved to vault");
  });

  it("control: a row from the composer, with no press, is still the operator's bubble", async () => {
    draw(buildOptimisticUserMessage("typed-1", "Pick a hosting plan: choose"));
    expect(document.querySelector("[data-operator-text]")).not.toBeNull();
    expect(document.querySelector('[data-ui-cards="response"]')).toBeNull();
  });
});
