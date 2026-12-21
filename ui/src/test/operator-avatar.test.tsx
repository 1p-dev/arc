/** @vitest-environment jsdom */

import { createContext, useContext, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OperatorIdentity } from "@/contexts/OperatorIdentityContext";

const state = vi.hoisted(() => ({
  operator: {
    displayName: "Ada Example",
    initials: "AE",
    cardPath: "/manage/contacts",
    ready: true,
  } as OperatorIdentity,
  message: {
    id: "msg-1",
    role: "user" as const,
    content: [{ type: "text", text: "Hello there" }],
    createdAt: new Date("2026-12-21T08:00:00.000Z"),
    metadata: { custom: {} },
  },
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children?: ReactNode }) => <div data-message-root>{children}</div>,
    Content: () => <span data-message-content />,
  },
  useMessage: () => state.message,
}));

vi.mock("@assistant-ui/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@assistant-ui/store")>()),
  useAuiState: (selector: (s: unknown) => unknown) => selector({ thread: { messages: [], isRunning: false } }),
}));

const MockOperatorContext = createContext<OperatorIdentity>({
  displayName: "Ada Example",
  initials: "AE",
  cardPath: "/manage/contacts",
  ready: true,
});

vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => useContext(MockOperatorContext),
}));

vi.mock("@/hooks/useJobAttentionState", () => ({
  useJobAttentionState: () => null,
  shouldSuppressTaskEvent: () => false,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Mai" }],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ httpBaseUrl: "https://example.test" }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
}));

import { ShareSelfFace } from "@/components/sharing/ShareSelfFace";
import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";

function renderUserMessage(operator: Partial<OperatorIdentity> = {}) {
  const identity: OperatorIdentity = {
    displayName: "Ada Example",
    initials: "AE",
    cardPath: "/manage/contacts",
    ready: true,
    ...operator,
  };
  const ui = (next: OperatorIdentity) => (
    <MockOperatorContext.Provider value={next}>
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>
    </MockOperatorContext.Provider>
  );
  const rendered = render(ui(identity));
  return {
    ...rendered,
    rerenderWith: (patch: Partial<OperatorIdentity>) => rendered.rerender(ui({ ...identity, ...patch })),
  };
}

afterEach(() => {
  cleanup();
});

describe("UserMessage operator avatar fallback chain", () => {
  it("renders initials with no generated face when neither avatarUrl nor gravatarUrl is set", () => {
    const { container } = renderUserMessage({ avatarUrl: undefined, gravatarUrl: undefined });
    expect(container.querySelector("img")).toBeNull();
    const avatars = screen.getAllByRole("img", { name: "Ada Example" });
    expect(avatars.length).toBeGreaterThan(0);
    for (const avatar of avatars) {
      expect(avatar).toHaveAttribute("aria-label", "Ada Example");
      expect(avatar).not.toHaveAttribute("aria-hidden", "true");
      const initials = avatar.querySelector("span");
      expect(initials).toHaveTextContent("AE");
      expect(initials).toHaveAttribute("aria-hidden", "true");
    }
  });

  it("keeps the same accessible role and name across picture, Gravatar, and initials states", () => {
    const { container } = renderUserMessage({
      avatarUrl: "/__avatars__/picture.png",
      gravatarUrl: "https://www.gravatar.com/avatar/ada?d=404",
    });

    // Picture state: announced by operator name; inner <img> stays hidden from a11y tree.
    const pictureAvatars = screen.getAllByRole("img", { name: "Ada Example" });
    expect(pictureAvatars.length).toBeGreaterThan(0);
    for (const avatar of pictureAvatars) {
      expect(avatar.querySelector("img")).toHaveAttribute("aria-hidden", "true");
    }

    // Gravatar state after picture fails: still announced by operator name.
    for (const img of Array.from(container.querySelectorAll("img"))) fireEvent.error(img);
    expect(screen.getAllByRole("img", { name: "Ada Example" }).length).toBeGreaterThan(0);

    // Initials fallback after Gravatar fails: still announced by operator name, visible initials aria-hidden.
    for (const img of Array.from(container.querySelectorAll("img"))) fireEvent.error(img);
    expect(container.querySelector("img")).toBeNull();
    const fallbackAvatars = screen.getAllByRole("img", { name: "Ada Example" });
    expect(fallbackAvatars.length).toBeGreaterThan(0);
    for (const avatar of fallbackAvatars) {
      expect(avatar.querySelector("span")).toHaveAttribute("aria-hidden", "true");
      expect(avatar.querySelector("span")).toHaveTextContent("AE");
    }
  });

  it("falls back from a failing avatarUrl to gravatarUrl, then to initials, never a generated face", () => {
    const { container } = renderUserMessage({
      avatarUrl: "/__avatars__/missing.png",
      gravatarUrl: "https://www.gravatar.com/avatar/ada?d=404",
    });

    const firstImgs = Array.from(container.querySelectorAll("img"));
    expect(firstImgs.length).toBeGreaterThan(0);
    for (const img of firstImgs) {
      expect(img.getAttribute("src")).toBe("/__avatars__/missing.png");
      fireEvent.error(img);
    }

    const secondImgs = Array.from(container.querySelectorAll("img"));
    expect(secondImgs.length).toBeGreaterThan(0);
    for (const img of secondImgs) {
      expect(img.getAttribute("src")).toBe("https://www.gravatar.com/avatar/ada?d=404");
      expect(img.getAttribute("src")).not.toContain("/__avatars__/generated/");
      fireEvent.error(img);
    }

    expect(container.querySelector("img")).toBeNull();
    expect(screen.getAllByText("AE").length).toBeGreaterThan(0);
  });

  it("falls back straight to initials when avatarUrl fails and gravatarUrl is absent", () => {
    const { container } = renderUserMessage({
      avatarUrl: "/__avatars__/broken.png",
      gravatarUrl: undefined,
    });

    const imgs = Array.from(container.querySelectorAll("img"));
    expect(imgs.length).toBeGreaterThan(0);
    for (const img of imgs) fireEvent.error(img);

    expect(container.querySelector("img")).toBeNull();
    expect(screen.getAllByText("AE").length).toBeGreaterThan(0);
  });

  it("retries when operator.avatarUrl changes to a new URL after an earlier failure", () => {
    const { container, rerenderWith } = renderUserMessage({
      avatarUrl: "/__avatars__/broken-v1.png",
      gravatarUrl: undefined,
    });

    for (const img of Array.from(container.querySelectorAll("img"))) fireEvent.error(img);
    expect(container.querySelector("img")).toBeNull();

    rerenderWith({ avatarUrl: "/__avatars__/fixed-v2.png" });

    const nextImg = container.querySelector("img");
    expect(nextImg).not.toBeNull();
    expect(nextImg!.getAttribute("src")).toBe("/__avatars__/fixed-v2.png");
  });
});

describe("ShareSelfFace with shared OperatorAvatar", () => {
  it("keeps bg-primary instead of AVATAR_STACK_FACE_CLASS's bg-muted and falls back to initials", () => {
    const { container } = render(
      <MockOperatorContext.Provider
        value={{
          displayName: "Ada Example",
          initials: "AE",
          cardPath: "/manage/contacts",
          avatarUrl: "/__avatars__/missing.png",
          ready: true,
        }}
      >
        <ShareSelfFace />
      </MockOperatorContext.Provider>,
    );

    const face = container.querySelector<HTMLElement>("[data-share-self-face]");
    expect(face).not.toBeNull();
    expect(face!.className).toContain("bg-primary");
    expect(face!.className).not.toContain("bg-muted");
    expect(face!.className).toContain("text-primary-foreground");

    fireEvent.error(face!.querySelector("img")!);
    expect(face!.querySelector("img")).toBeNull();
    expect(face!.textContent).toBe("AE");
  });
});
