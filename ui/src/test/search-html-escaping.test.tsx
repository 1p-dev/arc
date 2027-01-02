/** @vitest-environment jsdom */

import { render } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  hits: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: false,
    ready: true,
    allProjects: true,
    scopeProjectId: undefined,
    selectedProjectId: undefined,
    selectedProject: undefined,
    setSelectedProjectId: vi.fn(),
  }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
}));

vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ continueSession: vi.fn() }),
  parseAgentIdFromKey: (key: string) => key.split(":")[0] ?? "",
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Main", isDefault: true }],
  useRecentSessions: () => ({ sessions: [], loading: false, refetch: vi.fn() }),
  useInfiniteSessions: () => ({
    sessions: [],
    totalCount: 0,
    loading: false,
    loadingMore: false,
    hasMore: false,
    loadMore: vi.fn(),
    refetch: vi.fn(),
  }),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useJobList: () => ({ jobs: [] }),
  useOperatorInbox: () => ({ messages: [] }),
  useSearch: () => ({
    results: { hits: state.hits, query: "refund", processingTimeMs: 1, estimatedTotalHits: state.hits.length },
    loading: false,
    error: null,
  }),
}));

import { formatSearchSnippet } from "@/components/search/HighlightedSearchText";
import { GatewayContext } from "@/gateway/store";
import SearchPage from "@/pages/Search";

const gateway = {
  status: "connected",
  request: vi.fn(async () => ({ ok: true, payload: {} })),
  onStatus: vi.fn(() => () => undefined),
  on: vi.fn(() => () => undefined),
};

function renderSearch(search: string) {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter initialEntries={[`/search${search}`]}>
        <Routes>
          <Route path="/search" element={<SearchPage />} />
        </Routes>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
}

describe("Search page HTML escaping", () => {
  beforeEach(() => {
    state.hits = [];
  });

  it("escapes HTML markup in public visitor chat titles and snippets while keeping <mark> highlights", () => {
    const injectedTitle =
      'Visitor <b id="pwn-title">bold</b> <form action="https://evil.example"><input name="x"></form> <mark>refund</mark>';
    const injectedBody =
      'Hello <img src="x" onerror="alert(1)" /><form id="pwn-form"><button>Go</button></form> <mark>refund</mark> please';

    state.hits = [
      {
        id: "session_message:agent:support:public:1:l:1:c0",
        type: "session_message",
        source_id: "agent:support:public:1:l:1",
        session_key: "agent:support:public:1",
        session_title: injectedTitle,
        title: injectedTitle,
        body: injectedBody,
        _formatted: {
          session_title: injectedTitle,
          title: injectedTitle,
          body: injectedBody,
        },
        entry_id: "e1",
        turn_no: 1,
        message_role: "user",
        speaker: "visitor",
        public_chat: true,
      },
    ];

    const { container: allView } = renderSearch("?q=refund");
    expect(allView.querySelector("form#pwn-form")).toBeNull();
    expect(allView.querySelector("form[action='https://evil.example']")).toBeNull();
    expect(allView.querySelector("img")).toBeNull();
    expect(allView.querySelector("b#pwn-title")).toBeNull();
    expect(allView.querySelectorAll("mark").length).toBeGreaterThanOrEqual(2);
    expect(allView.textContent).toContain('<form id="pwn-form">');
    expect(allView.textContent).toContain("refund");

    const { container: chatView } = renderSearch("?q=refund&scope=chats");
    expect(chatView.querySelector("form#pwn-form")).toBeNull();
    expect(chatView.querySelector("form[action='https://evil.example']")).toBeNull();
    expect(chatView.querySelector("img")).toBeNull();
    expect(chatView.querySelector("b#pwn-title")).toBeNull();
    expect(chatView.querySelectorAll("mark").length).toBeGreaterThanOrEqual(2);
    expect(chatView.textContent).toContain('<img src="x" onerror="alert(1)" />');
  });

  it("escapes literal <mark> tags when the hit has no _formatted snippet", () => {
    state.hits = [
      {
        id: "workspace_file:ws-1:notes.md",
        type: "workspace_file",
        source_id: "ws-1:notes.md",
        workspace_id: "ws-1",
        title: "<mark>unformatted</mark> <script>alert(1)</script>",
        body: "<mark>body</mark> <iframe src='https://evil.example'></iframe>",
      },
    ];

    const { container } = renderSearch("?q=unformatted");
    expect(container.querySelector("mark")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).toContain("<mark>unformatted</mark>");
    expect(container.textContent).toContain("<iframe src='https://evil.example'></iframe>");
  });

  it("strips HTML comments and chat-attachments manifests from search snippets without cutting mark tags", () => {
    const withNoise =
      'Before <!-- hidden comment --> middle <chat-attachments>{"files":["secret.pdf"]}</chat-attachments> <mark>refund</mark>';
    expect(formatSearchSnippet(withNoise, 240, true)).toBe("Before middle <mark>refund</mark>");

    const cutOpenAndShort =
      'partial"}</chat-attachments> real <mark>refund</mark> text <chat-attachments>{"truncated":true';
    expect(formatSearchSnippet(cutOpenAndShort, 240, true)).toBe("real <mark>refund</mark> text");

    // 240-char slice landing inside `<mark>` stops before the tag rather than emitting `<m`.
    const cutOpeningMark = `${"a".repeat(238)}<mark>refund</mark> tail`;
    expect(formatSearchSnippet(cutOpeningMark, 240, true)).toBe("a".repeat(238));

    // 240-char slice landing inside `</mark>` keeps the closing tag intact rather than emitting `<`.
    const cutClosingMark = `${"a".repeat(230)}<mark>ref</mark> tail`;
    expect(formatSearchSnippet(cutClosingMark, 240, true)).toBe(`${"a".repeat(230)}<mark>ref</mark>`);

    // Rendered in SearchPage across both All (240) and Chats (280) views.
    const longBody = `${"x".repeat(278)}<mark>refund</mark> <!-- hidden --> <chat-attachments>{"a":1}</chat-attachments>`;
    state.hits = [
      {
        id: "session_message:agent:main:aa:chat-1:l:1:c0",
        type: "session_message",
        source_id: "agent:main:aa:chat-1:l:1",
        session_key: "agent:main:aa:chat-1",
        session_title: "Billing",
        title: "Billing",
        body: longBody,
        _formatted: {
          session_title: "Billing",
          title: "Billing",
          body: longBody,
        },
        entry_id: "e2",
        turn_no: 2,
        message_role: "user",
      },
    ];

    const { container } = renderSearch("?q=refund&scope=chats");
    expect(container.textContent).not.toContain("<m");
    expect(container.textContent).not.toContain("hidden");
    expect(container.textContent).not.toContain("chat-attachments");
  });

  it("strips a leading delayed queued message banner from user search message snippets while keeping mid-line quotes", () => {
    const delayedBanner =
      "[Delayed queued message: sent 2026-12-02T10:34:11.520Z (50 min ago); no gateway restart. Verify it is still current before acting.]";
    const delayedBody = `${delayedBanner}\n\nPlease review the quarterly invoice before noon.`;
    const delayedFormatted = `${delayedBanner}\n\nPlease review the quarterly <mark>invoice</mark> before noon.`;
    const quotedBody = `Why did the preview show ${delayedBanner} for the invoice?`;
    const quotedFormatted = `Why did the preview show ${delayedBanner} for the <mark>invoice</mark>?`;

    state.hits = [
      {
        id: "session_message:agent:main:aa:chat-1:l:1:c0",
        type: "session_message",
        source_id: "agent:main:aa:chat-1:l:1",
        session_key: "agent:main:aa:chat-1",
        session_title: "Billing",
        title: "Billing",
        body: delayedBody,
        _formatted: { session_title: "Billing", title: "Billing", body: delayedFormatted },
        entry_id: "e3",
        turn_no: 3,
        message_role: "user",
      },
      {
        id: "session_message:agent:main:aa:chat-2:l:1:c0",
        type: "session_message",
        source_id: "agent:main:aa:chat-2:l:1",
        session_key: "agent:main:aa:chat-2",
        session_title: "Support",
        title: "Support",
        body: quotedBody,
        _formatted: { session_title: "Support", title: "Support", body: quotedFormatted },
        entry_id: "e4",
        turn_no: 1,
        message_role: "user",
      },
    ];

    const { container } = renderSearch("?q=invoice&scope=chats");
    expect(container.textContent).toContain("Please review the quarterly invoice before noon.");
    expect(container.textContent).toContain("Why did the preview show [Delayed queued message:");
    // The delayed hit's banner was stripped (only the mid-line quote carries the banner text).
    const bannerCount = (container.textContent?.match(/\[Delayed queued message:/g) ?? []).length;
    expect(bannerCount).toBe(1);
  });

  it("strips leading lateness banners in the Chats tab (scope=sessions) while keeping matched words highlighted", () => {
    const delayedBanner =
      "[Delayed queued message: sent 2026-12-02T10:34:11.520Z (2 h 30 min ago); crossed gateway restart. Verify it is still current before acting.]";
    const lateTimerBanner =
      "[Late timer callback: due at 2026-11-20T10:18:00.000Z, delivered 18 min late. It fired on time and waited 18 min for this chat's turn to end.]";

    state.hits = [
      {
        id: "session_message:agent:main:aa:chat-1:l:1:c0",
        type: "session_message",
        source_id: "agent:main:aa:chat-1:l:1",
        session_key: "agent:main:aa:chat-1",
        session_title: "Billing",
        title: "Billing",
        body: `${delayedBanner}\n\nPlease review the quarterly invoice before noon.`,
        _formatted: {
          session_title: "Billing",
          title: "Billing",
          body: `${delayedBanner}\n\nPlease review the quarterly <mark>invoice</mark> before noon.`,
        },
        entry_id: "e5",
        turn_no: 3,
        message_role: "user",
      },
      {
        id: "session_message:agent:main:aa:chat-2:l:1:c0",
        type: "session_message",
        source_id: "agent:main:aa:chat-2:l:1",
        session_key: "agent:main:aa:chat-2",
        session_title: "Alerts",
        title: "Alerts",
        body: `${lateTimerBanner}\n\nCheck the invoice webhook.`,
        _formatted: {
          session_title: "Alerts",
          title: "Alerts",
          body: `${lateTimerBanner}\n\nCheck the <mark>invoice</mark> webhook.`,
        },
        entry_id: "e6",
        turn_no: 2,
        message_role: "user",
      },
      {
        id: "session_message:agent:main:aa:chat-3:l:1:c0",
        type: "session_message",
        source_id: "agent:main:aa:chat-3:l:1",
        session_key: "agent:main:aa:chat-3",
        session_title: "Support",
        title: "Support",
        body: `Why did the preview show ${delayedBanner} for the invoice?`,
        _formatted: {
          session_title: "Support",
          title: "Support",
          body: `Why did the preview show ${delayedBanner} for the <mark>invoice</mark>?`,
        },
        entry_id: "e7",
        turn_no: 1,
        message_role: "user",
      },
    ];

    const { container } = renderSearch("?q=invoice&scope=sessions");
    expect(container.textContent).toContain("Please review the quarterly invoice before noon.");
    expect(container.textContent).toContain("Check the invoice webhook.");
    expect(container.textContent).toContain("Why did the preview show [Delayed queued message:");
    expect(container.textContent).not.toContain("[Late timer callback:");
    const delayedCount = (container.textContent?.match(/\[Delayed queued message:/g) ?? []).length;
    expect(delayedCount).toBe(1);
    const marks = Array.from(container.querySelectorAll("mark")).map((el) => el.textContent);
    expect(marks).toEqual(["invoice", "invoice", "invoice"]);
  });
});
