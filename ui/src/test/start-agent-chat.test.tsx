/** @vitest-environment jsdom */

/** `useStartAgentChat` opens a blank chat with an agent: on the site's own route, and on the panel's in the Sidekick panel. */

import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const resetChat = vi.hoisted(() => vi.fn());
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ resetChat }) }));

import { useStartAgentChat } from "@/hooks/useStartAgentChat";
import { PRESENTATION_PARAM, SIDEBAR_PRESENTATION } from "@/lib/presentation";

function startFrom(address: string) {
  const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={[address]}>{children}</MemoryRouter>;
  const { result } = renderHook(() => ({ start: useStartAgentChat(), location: useLocation() }), { wrapper });
  act(() => result.current.start("shop-coder"));
  return result.current.location;
}

beforeEach(() => vi.clearAllMocks());

describe("useStartAgentChat", () => {
  it("opens the agent's blank chat on the site", () => {
    const location = startFrom("/chat/agent/shop-coder/aa/chat-1");
    expect(location.pathname + location.search).toBe("/chat/shop-coder");
    expect(resetChat).toHaveBeenCalledWith("shop-coder");
  });

  it("stays inside the Sidekick panel, on the agent's new chat there", () => {
    const location = startFrom(`/sidekick/shop-coder/chat-1?${PRESENTATION_PARAM}=${SIDEBAR_PRESENTATION}`);
    expect(location.pathname).toBe("/sidekick/shop-coder/new");
    expect(new URLSearchParams(location.search).get(PRESENTATION_PARAM)).toBe(SIDEBAR_PRESENTATION);
  });
});
