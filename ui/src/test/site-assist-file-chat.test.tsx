/** @vitest-environment jsdom */
import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// "Chat about this file" (private-repo/1p/plans/panels/ ruling 37): a file tab beside a page
// opens the side chat on a conversation about that file. Only a key is made:
// nothing is stored until the first message. The file, and a save made since
// the last message, ride on every turn's site-context marker.

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import { SiteAssistProvider, takeSiteAssistTurn, useSiteAssist } from "@/site-assist/SiteAssistContext";
import { buildSiteMarker } from "@/site-assist/site-marker";

type Assist = ReturnType<typeof useSiteAssist>;

function mount() {
  const ref: { current: Assist | null } = { current: null };
  function Probe() {
    ref.current = useSiteAssist();
    return null;
  }
  render(
    <SiteAssistProvider>
      <Probe />
    </SiteAssistProvider>,
  );
  return ref as { current: Assist };
}

function stored() {
  return JSON.parse(localStorage.getItem("player-one.siteAssist.v1") ?? "{}") as Record<string, unknown>;
}

describe("chat about this file", () => {
  it("opens the side chat on a new conversation about the file, and stores nothing but the key until a message", () => {
    localStorage.setItem("player-one.siteAssist.v1", JSON.stringify({ sessionKey: "agent:main:aa:general", bootstrapped: true }));
    const assist = mount();
    expect(assist.current.sessionKey).toBe("agent:main:aa:general");

    act(() => assist.current.chatAboutFile({ workspaceId: "ws1", path: "docs/plan.md", workspaceName: "Site" }));
    expect(assist.current.isOpen).toBe(true);
    expect(assist.current.panelMode).toBe("chat");
    // A new conversation: the old key is let go, and the panel mints the next one when it shows the chat.
    expect(assist.current.sessionKey).toBeUndefined();
    expect(assist.current.aboutFile).toEqual({ workspaceId: "ws1", path: "docs/plan.md", workspaceName: "Site" });
    expect(stored()).toMatchObject({ about: { workspaceId: "ws1", path: "docs/plan.md" }, bootstrapped: false });
    expect(stored().sessionKey).toBeUndefined();

    let key = "";
    act(() => {
      key = assist.current.ensureSessionKey("main");
    });
    expect(key).toMatch(/^agent:main:aa:/);

    // The same file again brings the same conversation back.
    act(() => assist.current.close());
    act(() => assist.current.chatAboutFile({ workspaceId: "ws1", path: "docs/plan.md" }));
    expect(assist.current.sessionKey).toBe(key);
    expect(assist.current.isOpen).toBe(true);
  });

  it("names the file on every turn, and a save since the last message once", () => {
    const assist = mount();
    act(() => assist.current.chatAboutFile({ workspaceId: "ws1", path: "notes.md" }));

    const first = takeSiteAssistTurn();
    expect(first.file).toEqual({ workspaceId: "ws1", path: "notes.md" });
    expect(first.surfaceChanged).toBe(true);
    expect(buildSiteMarker(first)).toContain('"file":{"workspaceId":"ws1","path":"notes.md"}');

    // A save of another file is not this conversation's business.
    act(() => assist.current.noteFileSaved({ workspaceId: "ws1", path: "other.md" }));
    expect(takeSiteAssistTurn().file?.savedSinceLastMessage).toBeUndefined();

    act(() => assist.current.noteFileSaved({ workspaceId: "ws1", path: "notes.md" }));
    expect(takeSiteAssistTurn().file).toEqual({ workspaceId: "ws1", path: "notes.md", savedSinceLastMessage: true });
    expect(takeSiteAssistTurn().file?.savedSinceLastMessage).toBeUndefined();
  });
});

describe("a new conversation in place of the open one", () => {
  it("lets the old key go, keeps the file it was about, and sends the surface brief again", () => {
    localStorage.setItem("player-one.siteAssist.v1", JSON.stringify({ sessionKey: "agent:main:aa:damaged", bootstrapped: true }));
    const assist = mount();
    const about = assist.current.aboutFile;

    act(() => assist.current.startNewConversation());

    expect(assist.current.sessionKey).toBeUndefined();
    expect(assist.current.aboutFile).toEqual(about);
    expect(stored().sessionKey).toBeUndefined();
    expect(stored().bootstrapped).toBe(false);

    let key = "";
    act(() => {
      key = assist.current.ensureSessionKey("main");
    });
    expect(key).toMatch(/^agent:main:aa:/);
    expect(key).not.toBe("agent:main:aa:damaged");
  });
});
