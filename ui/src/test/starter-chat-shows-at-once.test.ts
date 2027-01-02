/** @vitest-environment jsdom */

/**
 * A press on a Things to try line leaves the hand on the chat list, whose rows keep still under a hand, so the chat it
 * starts would wait out of sight while its line was already gone. It is let in at once; other new chats still wait.
 */
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const navigate = vi.fn();
vi.mock("react-router-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router-dom")>()),
  useNavigate: () => navigate,
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({}) }));
vi.mock("@/hooks/useProjectAwareNavigate", () => ({ useSelectProjectForNavigation: () => vi.fn() }));

import { holdRows } from "@/components/sidebar/recent-chats/list-hold";
import { useStartChat } from "@/hooks/useStartChat";
import { sessionKeyFromChatPath } from "@/lib/chat-routes";

const row = (key: string, updatedAt: number) => ({ key, updatedAt });

/** The key of the chat `startChat` opened, read from where it went. */
async function start(options: { starterId?: string }): Promise<string> {
  const { result } = renderHook(() => useStartChat());
  navigate.mockClear();
  await result.current({ prompt: "Check my email please", agentId: "main", ...options });
  return sessionKeyFromChatPath(String(navigate.mock.calls[0][0])) as string;
}

describe("a chat started from a line of the list", () => {
  const shown = [row("agent:main:aa:older", 10)];
  const held = (key: string) => holdRows(shown, [row(key, 20), ...shown], new Set(), true).map((each) => each.key);

  it("takes its place at once under a resting hand", async () => {
    const key = await start({ starterId: "check-email" });
    expect(key).toMatch(/^agent:main:/);
    expect(held(key)).toEqual([key, "agent:main:aa:older"]);
  });

  it("is the only kind let in: a chat started elsewhere still waits", async () => {
    const key = await start({});
    expect(held(key)).toEqual(["agent:main:aa:older"]);
  });
});
