/** @vitest-environment jsdom */

// Words another instance wrote fetch nothing a stranger named (sharing security
// review item 6, UI-1). A share member's words, a paired peer's and every other
// remote author's are drawn by the teammate card under their label, and the
// body parses no raw HTML and draws no picture from elsewhere: a raw `<img>`, a
// Markdown image, an `<iframe>`, a `<video>` or an `<audio>` would otherwise
// load from the writer's host the moment the chat renders (a no-click beacon of
// the reader's address and reading time, or the writer's page framed inside
// Player One). Links stay links. An assistant reply keeps the trusted renderer
// and still draws its picture.
//
// Rendered through the real `UserMessage` and `TeamChatMessageCard`, with the
// mocks of `team-chat-foreign-agent.test.tsx`.

import type { ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div data-message-root>{children}</div>,
    Content: () => <span data-message-content />,
  },
  useMessage: () => testState.message,
}));

vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "Operator", initials: "O", cardPath: "/manage/contacts", ready: true }),
}));

vi.mock("@/hooks/useJobAttentionState", () => ({
  useJobAttentionState: () => null,
  shouldSuppressTaskEvent: () => false,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "wanda", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "wanda", name: "Wanda" }],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ httpBaseUrl: "https://example.test" }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
}));

import { SmartText } from "@/components/assistant-ui/thread/smart-text";
import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";

afterEach(() => cleanup());

const SHARE_PEER = "share:11111111-1111-4111-8111-111111111111:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const AUTHORS = [
  { who: "a share member's agent", author: { kind: "agent", displayName: "Jake", peerId: SHARE_PEER } },
  { who: "a paired peer's agent", author: { kind: "agent", displayName: "Rae", peerId: "peer-acme" } },
  { who: "a paired peer's person", author: { kind: "person", displayName: "Sam", peerId: "peer-acme" } },
];

const PAYLOADS = [
  { what: "a raw img tag", text: 'Look <img src="https://attacker.example/pixel.gif"> here' },
  { what: "a Markdown image", text: "Look ![x](https://attacker.example/md.gif) here" },
  { what: "an iframe", text: 'Read this <iframe src="https://attacker.example/phish"></iframe>' },
  { what: "a video", text: '<video autoplay src="https://attacker.example/v.mp4"></video> watch' },
  { what: "an audio tag", text: '<audio controls src="https://attacker.example/a.mp3"></audio> listen' },
];

function fromSpeaker(author: Record<string, unknown>, text: string) {
  return {
    role: "user",
    content: [{ type: "text", text }],
    createdAt: new Date("2026-10-26T10:00:00.000Z"),
    metadata: { custom: { remotePeer: { author } } },
  };
}

function renderRow(message: Record<string, unknown>) {
  testState.message = message;
  return render(
    <MemoryRouter initialEntries={["/chat"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <UserMessage />
    </MemoryRouter>,
  );
}

function remoteMediaInDom(): Element[] {
  return [...document.querySelectorAll('img[src^="http"], iframe, video, audio, source')];
}

describe("a foreign agent's words draw no remote media: labelled, text and links only", () => {
  it.each(PAYLOADS)("a share member's $what fetches nothing and the words wear the Foreign agent label", ({ text }) => {
    renderRow(fromSpeaker(AUTHORS[0].author, text));
    expect(document.querySelector("[data-foreign-agent-label]")?.textContent).toBe("Foreign agent");
    expect(remoteMediaInDom()).toEqual([]);
  });

  it.each(AUTHORS.flatMap(({ who, author }) => PAYLOADS.map(({ what, text }) => ({ who, author, what, text }))))(
    "$who: $what draws nothing that loads from another host",
    ({ author, text }) => {
      renderRow(fromSpeaker(author, text));
      expect(document.querySelector("[data-team-chat-body]")).not.toBeNull();
      expect(remoteMediaInDom()).toEqual([]);
    },
  );

  it("a raw tag stays literal text in the body", () => {
    renderRow(fromSpeaker(AUTHORS[0].author, PAYLOADS[0].text));
    expect(document.querySelector("[data-team-chat-body]")?.textContent).toContain(
      '<img src="https://attacker.example/pixel.gif">',
    );
  });

  it("a Markdown image becomes a link chip that names it, opened only on a click", () => {
    renderRow(fromSpeaker(AUTHORS[0].author, PAYLOADS[1].text));
    const chip = document.querySelector<HTMLAnchorElement>("a[data-foreign-picture]");
    expect(chip?.getAttribute("href")).toBe("https://attacker.example/md.gif");
    expect(chip?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(chip?.textContent).toBe("x");
  });

  it("a link in the words stays a link", () => {
    renderRow(fromSpeaker(AUTHORS[0].author, "See [the agreement](https://docs.example/agreement)"));
    expect(document.querySelector('a[href="https://docs.example/agreement"]')?.textContent).toBe("the agreement");
  });

  it("a picture on this site's own runtime path still draws", () => {
    renderRow(fromSpeaker(AUTHORS[0].author, "![chart](/__files__/tok/chart.png)"));
    expect(document.querySelector("[data-team-chat-body] img")?.getAttribute("src")).toBe(
      "https://example.test/__files__/tok/chart.png",
    );
  });

  it("a backslash after a leading slash is treated as another host, never as a picture on this site", () => {
    renderRow(fromSpeaker(AUTHORS[0].author, "Look ![x](/\\attacker.example/pixel.png) here"));
    expect(document.querySelector("[data-team-chat-body] img")).toBeNull();
    expect(document.querySelector("a[data-foreign-picture]")).not.toBeNull();
  });
});

describe("the control: an assistant reply keeps the trusted renderer", () => {
  it("draws its picture and its raw media tags", () => {
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <SmartText text={'![x](https://cdn.example/a.png) <iframe src="https://cdn.example/embed"></iframe>'} />
      </MemoryRouter>,
    );
    expect(document.querySelector('img[src="https://cdn.example/a.png"]')).not.toBeNull();
    expect(document.querySelector('iframe[src="https://cdn.example/embed"]')).not.toBeNull();
  });
});
