/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fullMap = vi.hoisted(() => ({
  opens: { all: "window", chats: {} } as { all?: string; chats: Record<string, string> } | null,
  setAll: vi.fn(),
  setChat: vi.fn(),
}));
vi.mock("@/components/apps/useFullMapOpens", () => ({ useFullMapOpens: () => fullMap }));

import ThisChatOrganisationPage from "@/components/chat-settings/organisation/ThisChatOrganisationPage";

const CHAT = "agent:main:main";

beforeEach(() => {
  fullMap.opens = { all: "window", chats: {} };
  fullMap.setChat.mockClear();
});
afterEach(cleanup);

/** This chat › Organisation (Frank, 25 Nov 2026, 14:48): where Open full map opens from this chat, over All chats. */
describe("This chat › Organisation", () => {
  it("follows All chats until the chat chooses its own, and says what All chats is", () => {
    render(<ThisChatOrganisationPage sessionKey={CHAT} readOnly={false} />);
    expect(screen.getByText(/which is Pop-out window now/)).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Use All chats setting" }).getAttribute("aria-checked")).toBe("true");
  });

  it("gives the chat its own choice, and follows All chats again", () => {
    const view = render(<ThisChatOrganisationPage sessionKey={CHAT} readOnly={false} />);
    fireEvent.click(screen.getByRole("radio", { name: "Browser tab" }));
    expect(fullMap.setChat).toHaveBeenLastCalledWith(CHAT, "browser");
    fullMap.opens = { all: "window", chats: { [CHAT]: "browser" } };
    view.rerender(<ThisChatOrganisationPage sessionKey={CHAT} readOnly={false} />);
    expect(screen.getByRole("radio", { name: "Browser tab" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "Use All chats setting" }));
    expect(fullMap.setChat).toHaveBeenLastCalledWith(CHAT, null);
  });
});
