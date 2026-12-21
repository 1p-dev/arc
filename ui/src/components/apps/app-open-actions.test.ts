import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_DRAFT_OFFERED_EVENT } from "@/lib/chat-draft-handoff";
import { readComposerDraft } from "@/lib/composer-drafts";
import { APP_WINDOW_OPEN_MESSAGE, openFromAppWindow, openInThisWindow, openLink, readAppWindowOpen } from "./app-open-actions";
import type { AppOpenAsk } from "./app-open";

/**
 * What the page does with an ask it has allowed (`app-open-actions.ts`): on a page or in a tab it goes there in this
 * window; in an app's own window it hands the ask to the Arc window that opened it, same origin only, or opens a new
 * tab. The window that is handed an ask reads it again as strictly as the port does.
 */

const ORIGIN = "https://arc.example.com";
const KEY = "agent:main:main";

afterEach(() => {
  window.localStorage.clear();
});

function offered() {
  const seen: unknown[] = [];
  const hear = (event: Event) => seen.push((event as CustomEvent).detail);
  window.addEventListener(CHAT_DRAFT_OFFERED_EVENT, hear);
  return { seen, stop: () => window.removeEventListener(CHAT_DRAFT_OFFERED_EVENT, hear) };
}

describe("opening an allowed ask in this window", () => {
  it("goes to the ask's path and offers no draft when it has none", () => {
    const navigate = vi.fn();
    const heard = offered();
    openInThisWindow({ kind: "chat", ref: KEY }, navigate);
    openInThisWindow({ kind: "agent", ref: "arc-coder" }, navigate);
    openInThisWindow({ kind: "job", ref: "job_1" }, navigate);
    heard.stop();
    expect(navigate.mock.calls).toEqual([["/chat/agent/main/main"], ["/agents/arc-coder"], ["/jobs/job_1"]]);
    expect(readComposerDraft(KEY)).toBeNull();
    expect(heard.seen).toEqual([]);
  });

  it("puts a chat's draft in its composer before it goes there", () => {
    const order: string[] = [];
    const navigate = vi.fn(() => order.push(`navigate, draft ${readComposerDraft(KEY)}`));
    const heard = offered();
    openInThisWindow({ kind: "chat", ref: KEY, draft: "The second logo." }, navigate);
    heard.stop();
    expect(order).toEqual(["navigate, draft The second logo."]);
    expect(heard.seen).toEqual([{ sessionKey: KEY, text: "The second logo." }]);
  });

  it("starts a new chat through startChat with a verified agent id, current projectId, prompt and skills", async () => {
    const navigate = vi.fn();
    const startChat = vi.fn(async () => undefined);
    const heard = offered();
    openInThisWindow(
      { kind: "new-chat", ref: "", prompt: "Help me start an arc.", skills: ["arc-router"] },
      navigate,
      window,
      undefined,
      { projectId: "proj-a", verifiedAgentId: "nova", startChat },
    );
    await Promise.resolve();
    heard.stop();
    expect(startChat).toHaveBeenCalledWith({
      prompt: "Help me start an arc.",
      agentId: "nova",
      projectId: "proj-a",
      skills: ["arc-router"],
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(heard.seen).toEqual([]);
  });

  it("checks both empty and named new-chat refs through resolveAgentId and fails closed on unlisted or hidden agents", async () => {
    const navigate = vi.fn();
    const startChat = vi.fn(async () => undefined);
    const listed = new Set(["aria", "arc-coder"]);
    const resolveAgentId = vi.fn(async (ref: string) => {
      if (ref === "") return "aria";
      return listed.has(ref) ? ref : null;
    });

    // Empty ref resolves to the install's default agent.
    openInThisWindow(
      { kind: "new-chat", ref: "", prompt: "Help me start an arc.", skills: ["arc-router"] },
      navigate,
      window,
      undefined,
      { projectId: "proj-b", resolveAgentId, startChat },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(startChat).toHaveBeenCalledWith({
      prompt: "Help me start an arc.",
      agentId: "aria",
      projectId: "proj-b",
      skills: ["arc-router"],
    });

    // Listed named ref is checked and allowed.
    startChat.mockClear();
    openInThisWindow(
      { kind: "new-chat", ref: "arc-coder", prompt: "Help me review this." },
      navigate,
      window,
      undefined,
      { projectId: "proj-b", resolveAgentId, startChat },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(resolveAgentId).toHaveBeenCalledWith("arc-coder");
    expect(startChat).toHaveBeenCalledWith({
      prompt: "Help me review this.",
      agentId: "arc-coder",
      projectId: "proj-b",
      skills: undefined,
    });

    // Unlisted/hidden named ref MUST be refused (with or without prompt, and even if a different verifiedAgentId is passed).
    startChat.mockClear();
    navigate.mockClear();
    openInThisWindow(
      { kind: "new-chat", ref: "hidden-agent", prompt: "Help me start an arc.", skills: ["arc-router"] },
      navigate,
      window,
      undefined,
      { projectId: "proj-b", verifiedAgentId: "aria", resolveAgentId, startChat },
    );
    openInThisWindow(
      { kind: "new-chat", ref: "hidden-agent" },
      navigate,
      window,
      undefined,
      { projectId: "proj-b", resolveAgentId, startChat },
    );
    // And with no verifier at all, a named ref fails closed instead of bypassing agents.list.
    openInThisWindow(
      { kind: "new-chat", ref: "hidden-agent", prompt: "Help me start an arc." },
      navigate,
      window,
      undefined,
      { projectId: "proj-b", startChat },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(resolveAgentId).toHaveBeenCalledWith("hidden-agent");
    expect(startChat).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });
});

type FakeOpener = { closed: boolean; location: { origin: string }; postMessage: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> };

function appWindow(opener: unknown) {
  const win = {
    opener,
    location: { origin: ORIGIN },
    open: vi.fn(() => null),
    dispatchEvent: vi.fn(() => true),
  };
  return win;
}

function sameOriginOpener(): FakeOpener {
  return { closed: false, location: { origin: ORIGIN }, postMessage: vi.fn(), focus: vi.fn() };
}

describe("opening an allowed ask from an app's own window", () => {
  it("hands the ask to the same-origin Arc window that opened it, to that origin only, and brings it forward", () => {
    const opener = sameOriginOpener();
    const win = appWindow(opener);
    const ask: AppOpenAsk = { kind: "chat", ref: KEY, draft: "The second logo." };
    openFromAppWindow(ask, win as unknown as Window);
    expect(opener.postMessage.mock.calls).toEqual([[{ type: APP_WINDOW_OPEN_MESSAGE, ask }, ORIGIN]]);
    expect(opener.focus).toHaveBeenCalledTimes(1);
    expect(win.open).not.toHaveBeenCalled();
    // The opener takes the draft as its own: this window writes none.
    expect(readComposerDraft(KEY)).toBeNull();
    expect(win.dispatchEvent).not.toHaveBeenCalled();
  });

  const crossOrigin = () => {
    const opener = { closed: false, postMessage: vi.fn(), focus: vi.fn() };
    Object.defineProperty(opener, "location", {
      get() {
        throw new DOMException("Blocked a frame with origin from accessing a cross-origin frame.", "SecurityError");
      },
    });
    return opener;
  };

  it.each([
    ["it has no opener", () => null],
    ["its opener has closed", () => ({ ...sameOriginOpener(), closed: true })],
    ["its opener is on another origin", crossOrigin],
    ["its opener reads as another origin", () => ({ ...sameOriginOpener(), location: { origin: "https://evil.example.com" } })],
  ])("opens a new tab at the ask's path when %s, and posts to nothing", (_why, makeOpener) => {
    const opener = makeOpener() as { postMessage?: ReturnType<typeof vi.fn>; focus?: ReturnType<typeof vi.fn> } | null;
    const win = appWindow(opener);
    openFromAppWindow({ kind: "agent", ref: "arc-coder" }, win as unknown as Window);
    expect(win.open.mock.calls).toEqual([["/agents/arc-coder", "_blank"]]);
    expect(opener?.postMessage ?? vi.fn()).not.toHaveBeenCalled();
    expect(opener?.focus ?? vi.fn()).not.toHaveBeenCalled();
  });

  it("writes a chat's draft before it opens the new tab, so the tab's composer restores it", () => {
    const win = appWindow(null);
    win.open.mockImplementation(() => {
      expect(readComposerDraft(KEY)).toBe("The second logo.");
      return null;
    });
    openFromAppWindow({ kind: "chat", ref: KEY, draft: "The second logo." }, win as unknown as Window);
    expect(win.open.mock.calls).toEqual([["/chat/agent/main/main", "_blank"]]);
    expect(win.dispatchEvent).toHaveBeenCalledTimes(1);
  });
});

describe("opening an outside page an app asked for (link)", () => {
  const URL_ASKED = "https://example.com/a?b=1#c";

  /** A window whose `open` is a spy and whose `location` and `opener` count every read: a link reads neither. */
  function watchedWindow(opener: unknown = null) {
    const reads = { location: 0, opener: 0 };
    const open = vi.fn(() => null);
    const win = { open, dispatchEvent: vi.fn(() => true) };
    Object.defineProperty(win, "location", {
      get() {
        reads.location += 1;
        return { origin: ORIGIN, href: `${ORIGIN}/apps/arc/arc-live`, assign: vi.fn(), replace: vi.fn() };
      },
    });
    Object.defineProperty(win, "opener", {
      get() {
        reads.opener += 1;
        return opener;
      },
    });
    return { win, open, reads };
  }

  it("opens it in a new tab with no opener and no referrer, and never touches this window's location", () => {
    const { win, open, reads } = watchedWindow();
    openLink(URL_ASKED, win as unknown as Window);
    expect(open.mock.calls).toEqual([[URL_ASKED, "_blank", "noopener,noreferrer"]]);
    expect(reads.location).toBe(0);
  });

  it("opens it from a page or a tab in a new tab, never moving the main pane or writing a draft", () => {
    const { win, open, reads } = watchedWindow();
    const navigate = vi.fn();
    const heard = offered();
    openInThisWindow({ kind: "link", ref: URL_ASKED }, navigate, win as unknown as Window);
    heard.stop();
    expect(open.mock.calls).toEqual([[URL_ASKED, "_blank", "noopener,noreferrer"]]);
    expect(navigate).not.toHaveBeenCalled();
    expect(reads.location).toBe(0);
    expect(heard.seen).toEqual([]);
  });

  it("opens it from an app's own window itself, and never hands it to the Arc window that opened it", () => {
    const opener = sameOriginOpener();
    const { win, open, reads } = watchedWindow(opener);
    openFromAppWindow({ kind: "link", ref: URL_ASKED }, win as unknown as Window);
    expect(open.mock.calls).toEqual([[URL_ASKED, "_blank", "noopener,noreferrer"]]);
    expect(opener.postMessage).not.toHaveBeenCalled();
    expect(opener.focus).not.toHaveBeenCalled();
    expect(reads).toEqual({ location: 0, opener: 0 });
  });

  it("opens it through this page's own window.open when no window is named, and this page stays where it is", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const before = window.location.href;
    try {
      openInThisWindow({ kind: "link", ref: URL_ASKED }, vi.fn());
      expect(open.mock.calls).toEqual([[URL_ASKED, "_blank", "noopener,noreferrer"]]);
      expect(window.location.href).toBe(before);
    } finally {
      open.mockRestore();
    }
  });

  it("opens a workspace ask in a panel tab beside the chat when onWorkspaceOpen is given, else in a new tab", () => {
    const wsRef = "workspace://ws-1/arc/coding-setup.md";
    const onWorkspaceOpen = vi.fn();
    const { win, open } = watchedWindow();
    const navigate = vi.fn();

    openInThisWindow({ kind: "workspace", ref: wsRef }, navigate, win as unknown as Window, onWorkspaceOpen);
    expect(onWorkspaceOpen).toHaveBeenCalledWith({ workspaceId: "ws-1", path: "arc/coding-setup.md", preview: undefined });
    expect(open).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    openInThisWindow({ kind: "workspace", ref: wsRef }, navigate, win as unknown as Window);
    expect(open).toHaveBeenCalledWith("/workspaces/ws-1?file=arc%2Fcoding-setup.md", "_blank", "noopener,noreferrer");
    expect(navigate).not.toHaveBeenCalled();

    open.mockClear();
    const opener = sameOriginOpener();
    const popup = watchedWindow(opener);
    openFromAppWindow({ kind: "workspace", ref: wsRef }, popup.win as unknown as Window);
    expect(popup.open).toHaveBeenCalledWith("/workspaces/ws-1?file=arc%2Fcoding-setup.md", "_blank", "noopener,noreferrer");
    expect(opener.postMessage).not.toHaveBeenCalled();
  });
});

describe("an ask handed to the main window, as it reads it", () => {
  const source = {} as MessageEventSource;
  const event = (data: unknown, over: Partial<{ origin: string; source: MessageEventSource | null }> = {}) =>
    ({ origin: ORIGIN, source, data, ...over }) as unknown as MessageEvent;
  const handed = (ask: unknown) => ({ type: APP_WINDOW_OPEN_MESSAGE, ask });

  it("takes an ask of the port's shape from a window on this origin", () => {
    expect(readAppWindowOpen(event(handed({ kind: "chat", ref: KEY })), ORIGIN)).toEqual({ kind: "chat", ref: KEY });
    expect(readAppWindowOpen(event(handed({ kind: "chat", ref: KEY, draft: "Yes." })), ORIGIN)).toEqual({ kind: "chat", ref: KEY, draft: "Yes." });
    expect(readAppWindowOpen(event(handed({ kind: "job", ref: "job_1" })), ORIGIN)).toEqual({ kind: "job", ref: "job_1" });
    expect(
      readAppWindowOpen(event(handed({ kind: "new-chat", ref: "", prompt: "Help me start an arc.", skills: ["arc-router"] })), ORIGIN),
    ).toEqual({ kind: "new-chat", ref: "", prompt: "Help me start an arc.", skills: ["arc-router"] });
  });

  it.each([
    ["another origin", event(handed({ kind: "chat", ref: KEY }), { origin: "https://evil.example.com" })],
    ["an app's opaque origin", event(handed({ kind: "chat", ref: KEY }), { origin: "null" })],
    ["this origin with another port", event(handed({ kind: "chat", ref: KEY }), { origin: `${ORIGIN}:8443` })],
    ["no source window", event(handed({ kind: "chat", ref: KEY }), { source: null })],
  ])("refuses an ask from %s", (_why, message) => {
    expect(readAppWindowOpen(message, ORIGIN)).toBeNull();
  });

  it.each([
    ["another type", { type: "player-one-app:open", ask: { kind: "chat", ref: KEY } }],
    ["the port's own shape", { t: "open", kind: "chat", ref: KEY }],
    ["a field riding along", { type: APP_WINDOW_OPEN_MESSAGE, ask: { kind: "chat", ref: KEY }, path: "/admin" }],
    ["no ask", { type: APP_WINDOW_OPEN_MESSAGE }],
    ["an ask that is nothing", handed(null)],
    ["an ask that is a string", handed("agent:main:main")],
    ["an ask that is an array", handed(["chat", KEY])],
    ["nothing", null],
    ["a string", APP_WINDOW_OPEN_MESSAGE],
  ])("refuses a message of %s", (_why, data) => {
    expect(readAppWindowOpen(event(data), ORIGIN)).toBeNull();
  });

  it.each([
    ["traversal", { kind: "chat", ref: "agent:main:../../admin" }],
    ["a page's path", { kind: "chat", ref: "/admin" }],
    ["a full address", { kind: "agent", ref: "https://evil.example.com/" }],
    ["a blank chat's route", { kind: "chat", ref: "agent:main" }],
    ["an unknown kind", { kind: "page", ref: "/admin" }],
    ["an extra field", { kind: "chat", ref: KEY, path: "/admin" }],
    ["a draft with a session", { kind: "session", ref: KEY, draft: "Yes." }],
    ["a draft with a right-to-left override", { kind: "chat", ref: KEY, draft: "Yes ‮" }],
    ["its own t of another kind", { t: "view", kind: "chat", ref: KEY }],
    ["its own t of a request", { t: "req", kind: "chat", ref: KEY }],
    ["an outside page, which an app's window opens itself", { kind: "link", ref: "https://example.com/" }],
  ])("reads the ask again as the port does, and refuses %s", (_why, ask) => {
    expect(readAppWindowOpen(event(handed(ask)), ORIGIN)).toBeNull();
  });
});
