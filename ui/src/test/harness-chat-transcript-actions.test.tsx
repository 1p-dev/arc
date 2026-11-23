/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const composer = vi.hoisted(() => ({ sessionKey: "" }));

vi.mock("@assistant-ui/react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useMessage: () => ({
    role: "assistant",
    metadata: { custom: { transcriptSeqs: [3], entryLocators: [{ entryId: "entry-3", turnNo: 2 }] } },
  }),
}));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: composer.sessionKey }),
}));
// The menu's own widget is not under test: list the items it is given.
vi.mock("@/components/RowActionsMenu", () => ({
  RowActionsDropdown: ({ items }: { items: Array<{ key: string; label: string }> }) => (
    <ul aria-label="Message actions">
      {items.map((item) => (
        <li key={item.key}>{item.label}</li>
      ))}
    </ul>
  ),
}));

import { MessageCallbacksContext, offeredTranscriptActions } from "@/components/assistant-ui/thread/contexts";
import { MessageOverflowMenu } from "@/components/assistant-ui/thread/message-parts";

/**
 * A coding harness keeps its own context, so Fork from here, Rewind to here and Delete message would change only what
 * Arc shows (operator, 2026-11-23). A message hides an action whose callback is absent (`message-parts.tsx`), so a
 * harness chat withholds all of them. Try again and edit-and-resend go too: they rewind first, which the runtime now
 * refuses there. The chat is a harness chat by its key, the signal the runtime reads.
 */

const actions = () => ({
  onForkAtMessage: vi.fn(),
  onDeleteMessage: vi.fn(),
  onRewindToMessage: vi.fn(),
  onReplayMessage: vi.fn(),
});

const ARC_CHAT = "agent:main:aa:6f1c3a52-0f7a-4d9e-9f0a-6b1f1b1d2c33";
const HARNESS_CHATS = [
  ["a harness's own chat", "agent:claude:acp:6f1c3a52-0f7a-4d9e-9f0a-6b1f1b1d2c33"],
  ["a harness agent's chat", "agent:robin:acp:6f1c3a52-0f7a-4d9e-9f0a-6b1f1b1d2c33"],
] as const;

describe("transcript actions in a coding-harness chat", () => {
  it.each(HARNESS_CHATS)("%s offers no fork, rewind, delete, try again or edit", (_name, sessionKey) => {
    expect(offeredTranscriptActions(actions(), { readOnly: false, remoteAgent: false, sessionKey })).toEqual({});
  });

  it("control: an ordinary Arc chat keeps all four", () => {
    const all = actions();
    expect(offeredTranscriptActions(all, { readOnly: false, remoteAgent: false, sessionKey: ARC_CHAT })).toEqual(all);
  });

  it("control: a chat with no key yet keeps all four", () => {
    const all = actions();
    expect(offeredTranscriptActions(all, { readOnly: false, remoteAgent: false, sessionKey: "" })).toEqual(all);
  });
});

function messageMenu(sessionKey: string): ReactNode {
  composer.sessionKey = sessionKey;
  const offered = offeredTranscriptActions(actions(), { readOnly: false, remoteAgent: false, sessionKey });
  return (
    <MessageCallbacksContext.Provider value={offered}>
      <MessageOverflowMenu />
    </MessageCallbacksContext.Provider>
  );
}

const menuItems = () => screen.getAllByRole("listitem").map((item) => item.textContent);

describe("a message's menu in a coding-harness chat", () => {
  it("keeps what is harmless and offers none of Fork from here, Rewind to here or Delete message", () => {
    render(messageMenu(HARNESS_CHATS[0][1]));

    expect(menuItems()).toEqual(["Turn 2", "Copy link"]);
  });

  it("control: an ordinary Arc chat's menu offers Fork from here, Rewind to here and Delete message too", () => {
    render(messageMenu(ARC_CHAT));

    expect(menuItems()).toEqual(["Turn 2", "Copy link", "Fork from here", "Rewind to here", "Delete message"]);
  });
});
