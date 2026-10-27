/** @vitest-environment jsdom */

// The files entry of a shared chat, and the line above its composer.
//
// `a2a-transfer` says a set of files moved between two instances. The owner
// wants to see what was sent (operator, 2026-09-21: "i should also be able to
// see links to received files ... how else can i see and inspect what is being
// sent"), and on the receiving side a file's name is the other instance's words
// and never enters an entry, so the way to see it is the FOLDER: a link through
// the chat's one workspace-link renderer, drawn only when the entry names the
// workspace the folder is in. The receiver's entry does (`workspaceId` beside
// `folder`), except when the runtime's destination rule had no answer, and the
// page never guesses one.
//
// The line under the composer (`BelowComposerRow`, on the left) says who the
// owner is talking to and what the other side sees of it. It is not drawn where it would be false (a sandboxed
// agent's chat), and the runtime's refusal stands in its place, as written,
// once the runtime has refused the owner's message there.

import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "wanda", name: "Wanda", identity: { avatarUrl: "/wanda.png" } }],
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "wanda" }),
  useChatIsCompacting: () => false,
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { MessageCallbacksContext } from "@/components/assistant-ui/thread/contexts";
import { HostedChatContext, type HostedChatView } from "@/components/chat/hosted-chat-context";
import { BelowComposerRow } from "@/components/chat/BelowComposerRow";
import { SharedChatComposerNotice } from "@/components/chat/SharedChatComposerNotice";
import { a2aTransferCardNotice, a2aTransferFolderHref } from "@/lib/a2a-connections";

afterEach(cleanup);

const HOSTED: HostedChatView = {
  agentName: "Wanda",
  otherSideName: "Acme Ltd",
  otherSideCount: 1,
  connectionLabels: new Map([["peer-1", "Acme Ltd"]]),
  speakerContacts: new Map(),
  agentSandboxed: false,
  ownerRefusal: null,
};

function Frame({ children, hosted = HOSTED, onWorkspaceOpen }: {
  children: ReactNode;
  hosted?: HostedChatView | null;
  onWorkspaceOpen?: (target: unknown) => void;
}) {
  return (
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <HostedChatContext.Provider value={hosted}>
        <MessageCallbacksContext.Provider value={{ onWorkspaceOpen }}>{children}</MessageCallbacksContext.Provider>
      </HostedChatContext.Provider>
    </MemoryRouter>
  );
}

const ARRIVED_TEXT =
  '2 files (1.2 MB) from the other instance arrived and were verified. They are in the workspace folder "inbox/1a2b3c4d".';

const arrived = (extra: Record<string, unknown> = {}) => ({
  a2aTransfer: {
    set: "1a2b3c4d",
    state: "arrived",
    side: "receiver",
    filesTotal: 2,
    filesDone: 2,
    filesFailed: 0,
    bytesTotal: 1_258_291,
    bytesDone: 1_258_291,
    folder: "inbox/1a2b3c4d",
    ...extra,
  },
});

describe("files that arrived from another installation", () => {
  it("says so in this instance's own sentence, and opens the folder when the entry names its workspace", () => {
    const onWorkspaceOpen = vi.fn();
    render(
      <Frame onWorkspaceOpen={onWorkspaceOpen}>
        <SystemNoticeCard
          system={{ type: "a2a-transfer", severity: "info", data: arrived({ workspaceId: "ws-wanda-7" }) }}
          text={ARRIVED_TEXT}
        />
      </Frame>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("2 files (1.2 MB) from the other instance arrived");
    const link = screen.getByRole("button", { name: "Open inbox/1a2b3c4d" });
    // The received set is a folder, and its chip says so.
    expect(link.querySelector("svg")?.classList.contains("lucide-folder")).toBe(true);
    fireEvent.click(link);
    expect(onWorkspaceOpen).toHaveBeenCalledTimes(1);
    expect(onWorkspaceOpen.mock.calls[0][0]).toMatchObject({ workspaceId: "ws-wanda-7", path: "inbox/1a2b3c4d" });
  });

  it("draws NO link when the entry does not say which workspace: the page never guesses one", () => {
    render(
      <Frame onWorkspaceOpen={vi.fn()}>
        <SystemNoticeCard system={{ type: "a2a-transfer", severity: "info", data: arrived() }} text={ARRIVED_TEXT} />
      </Frame>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("arrived and were verified");
    expect(screen.queryByRole("button")).toBeNull();
    expect(a2aTransferCardNotice({ type: "a2a-transfer", data: arrived() })).toEqual({ side: "receiver", state: "arrived" });
  });

  it("never shows a file's name, even if an entry carried one", () => {
    const { container } = render(
      <Frame>
        <SystemNoticeCard
          system={{
            type: "a2a-transfer",
            severity: "info",
            data: arrived({ workspaceId: "ws-wanda-7", names: ["their-secret-plan.pdf"], fileName: "their-secret-plan.pdf" }),
          }}
          text={ARRIVED_TEXT}
        />
      </Frame>,
    );
    expect(container.textContent).not.toContain("their-secret-plan");
  });

  it("links the folder of a set that only partly arrived, and no folder of one that did not arrive at all", () => {
    const partly = { ...arrived({ workspaceId: "ws-wanda-7" }).a2aTransfer, state: "failed", filesDone: 1, filesFailed: 1 };
    expect(a2aTransferCardNotice({ type: "a2a-transfer", data: { a2aTransfer: partly } })).toEqual({
      side: "receiver",
      state: "failed",
      folderLink: { workspaceId: "ws-wanda-7", folder: "inbox/1a2b3c4d" },
    });
    const none = { ...partly, filesDone: 0, filesFailed: 2 };
    expect(a2aTransferCardNotice({ type: "a2a-transfer", data: { a2aTransfer: none } })).toEqual({
      side: "receiver",
      state: "failed",
    });
  });

  it("draws the three a person may be waiting on, and none of the progress states", () => {
    const base = arrived().a2aTransfer;
    const drawn = (a2aTransfer: Record<string, unknown>) =>
      a2aTransferCardNotice({ type: "a2a-transfer", data: { a2aTransfer } }) !== null;
    expect(drawn({ ...base, side: "receiver", state: "arrived" })).toBe(true);
    expect(drawn({ ...base, side: "receiver", state: "failed" })).toBe(true);
    expect(drawn({ ...base, side: "sender", state: "failed" })).toBe(true);
    for (const state of ["offered", "fetching", "recovered"]) {
      expect(drawn({ ...base, side: "receiver", state })).toBe(false);
      expect(drawn({ ...base, side: "sender", state })).toBe(false);
    }
    expect(drawn({ ...base, side: "sender", state: "arrived" })).toBe(false);
    // The sender's side has no folder here, whatever the entry says.
    expect(
      a2aTransferCardNotice({
        type: "a2a-transfer",
        data: { a2aTransfer: { ...base, side: "sender", state: "failed", workspaceId: "ws-1" } },
      }),
    ).toEqual({ side: "sender", state: "failed" });
  });

  it("draws nothing, and does not throw, for data that will not read", () => {
    for (const data of [undefined, {}, { a2aTransfer: "arrived" }, { a2aTransfer: { state: "arrived", side: "receiver" } }]) {
      const { container } = render(
        <Frame>
          <SystemNoticeCard system={{ type: "a2a-transfer", severity: "info", data: data as never }} text={ARRIVED_TEXT} />
        </Frame>,
      );
      expect(container).toBeEmptyDOMElement();
      cleanup();
    }
  });

  it("builds an address the chat's workspace-link parser reads back, whatever the folder holds", () => {
    expect(a2aTransferFolderHref({ workspaceId: "ws 7", folder: "inbox/a b/c#d" })).toBe(
      "workspace://ws%207/inbox/a%20b/c%23d",
    );
  });
});

/**
 * THE FALLBACK FOR A TYPE NOBODY HANDLES IS `null`, so a typed entry with no
 * case here is a line the runtime wrote and nobody ever sees. That is the
 * regression this locks: the runtime's sentence, drawn as a muted system row.
 */
describe("a message that could not be announced to the other installation", () => {
  const UNDELIVERED_TEXT =
    "Not delivered yet: the other side could not be reached. It will arrive when they next check in.";

  it("shows the runtime's sentence, with nothing to press", () => {
    render(
      <Frame>
        <SystemNoticeCard
          system={{ type: "a2a-undelivered", severity: "warn", data: { a2aUndelivered: { reason: "unreachable" } } }}
          text={UNDELIVERED_TEXT}
        />
      </Frame>,
    );
    expect(screen.getByRole("status")).toHaveTextContent(UNDELIVERED_TEXT);
    // Nothing here can hurry the message along, so the row offers no action.
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("somebody joining the chat with an invite", () => {
  it("shows the runtime's line naming who joined, with nothing to press", () => {
    render(
      <Frame>
        <SystemNoticeCard
          system={{
            type: "a2a-chat-joined",
            severity: "info",
            data: { a2aChatJoined: { contextKey: "g:c", contactId: "contact-1", handle: "c-7kq2" } },
          }}
          text="Rae (of acme.example) joined"
        />
      </Frame>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Rae (of acme.example) joined");
    expect(screen.queryByRole("button")).toBeNull();
  });
});

const SANDBOXED_SENTENCE =
  "This conversation's agent is sandboxed, so everything it says in this chat goes to the other side. Your message was not sent.";

describe("the line under the composer", () => {
  it("says who the owner is talking to, and that the other side sees only what the agent sends them", () => {
    render(
      <Frame>
        <SharedChatComposerNotice />
      </Frame>,
    );
    expect(document.querySelector("[data-shared-chat-composer-notice]")).toHaveTextContent(
      "You are talking to Wanda. Acme Ltd sees only what it sends them.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("in a team room says Multiple users, one line, with no names and no count", () => {
    for (const otherSideCount of [2, 3, 7]) {
      render(
        <Frame hosted={{ ...HOSTED, otherSideCount }}>
          <SharedChatComposerNotice />
        </Frame>,
      );
      const line = document.querySelector("[data-shared-chat-composer-notice]");
      expect(line).toHaveTextContent("You are talking to Wanda. Multiple users see only what it sends them.");
      expect(line?.textContent).not.toContain("Acme Ltd");
      expect(line?.textContent).not.toContain(String(otherSideCount));
      cleanup();
    }
  });

  it("names the other side generically when this instance has no label for it", () => {
    render(
      <Frame hosted={{ ...HOSTED, otherSideName: "Another installation" }}>
        <SharedChatComposerNotice />
      </Frame>,
    );
    expect(document.querySelector("[data-shared-chat-composer-notice]")).toHaveTextContent(
      "You are talking to Wanda. Another installation sees only what it sends them.",
    );
  });

  it("says NOTHING in a sandboxed agent's chat, where that sentence would be false", () => {
    const { container } = render(
      <Frame hosted={{ ...HOSTED, agentSandboxed: true }}>
        <SharedChatComposerNotice />
      </Frame>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the runtime's refusal as written, in place of the line, once the owner's message was refused", () => {
    for (const agentSandboxed of [true, false]) {
      render(
        <Frame hosted={{ ...HOSTED, agentSandboxed, ownerRefusal: SANDBOXED_SENTENCE }}>
          <SharedChatComposerNotice />
        </Frame>,
      );
      const refusal = screen.getByRole("alert");
      expect(refusal.textContent).toBe(SANDBOXED_SENTENCE);
      expect(document.querySelector("[data-shared-chat-composer-notice]")).toBeNull();
      cleanup();
    }
  });

  /**
   * Where it sits (operator, 2026-09-23): in the row below the composer, on the
   * left, with the page's footnote on the right. The same row, and the same
   * left-hand slot, as the imported agent's line.
   */
  it("sits on the left of the row below the composer, before the page's footnote", () => {
    render(
      <Frame>
        <BelowComposerRow externalAudienceAgentName={null} footnote={<button type="button">LLM only</button>} inBand />
      </Frame>,
    );
    const line = document.querySelector("[data-shared-chat-composer-notice]");
    const row = line?.closest("[data-below-composer-row]");
    expect(row).not.toBeNull();
    expect(row!.firstElementChild).toBe(line);
    expect(line!.className).toContain("flex-1");
    const hint = screen.getByRole("button", { name: "LLM only" });
    expect(row!.contains(hint)).toBe(true);
    expect(hint.parentElement?.className).toContain("ml-auto");
  });

  it("puts the runtime's refusal in the same place, and leaves the row empty and hidden in a sandboxed agent's chat", () => {
    render(
      <Frame hosted={{ ...HOSTED, ownerRefusal: SANDBOXED_SENTENCE }}>
        <BelowComposerRow externalAudienceAgentName={null} inBand={false} />
      </Frame>,
    );
    expect(screen.getByRole("alert").closest("[data-below-composer-row]")).not.toBeNull();
    cleanup();

    render(
      <Frame hosted={{ ...HOSTED, agentSandboxed: true }}>
        <BelowComposerRow externalAudienceAgentName={null} inBand={false} />
      </Frame>,
    );
    const row = document.querySelector("[data-below-composer-row]");
    expect(row).toBeEmptyDOMElement();
    expect(row!.className).toContain("empty:hidden");
  });

  it("CONTROL: draws nothing in a chat that is not shared", () => {
    const { container } = render(
      <Frame hosted={null}>
        <SharedChatComposerNotice />
      </Frame>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
