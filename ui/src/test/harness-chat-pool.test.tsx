/** @vitest-environment jsdom */

/** Which chats on a coding harness keep the choice of their account pool, and where the link to it leads. */
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ rows: {} as Record<string, { harness?: string }> }));

vi.mock("@/gateway/sessionIndexReadCache", () => ({
  useSessionIndexEntry: (key: string | null | undefined) => (key ? (state.rows[key] ?? null) : null),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "robin", executionKind: "acp" },
    { id: "dina", executionKind: "embedded" },
    { id: "undescribed" },
  ],
}));

import { linkToChatSettings } from "@/components/chat-settings/chat-settings-link";
import { harnessChatChoosesPool, useHarnessChatChoosesPool } from "@/components/pools/harness-chat-pool";

const chooses = (key: string | null) => renderHook(() => useHarnessChatChoosesPool(key)).result.current;

beforeEach(() => {
  state.rows = {};
});

describe("a harness chat's choice of its account pool", () => {
  it.each(["claude", "codex"])("is there for an ordinary agent's chat on %s, whatever the chat's key", (harness) => {
    state.rows = { "agent:dina:aa:one": { harness }, "agent:dina:acp:two": { harness } };
    expect(chooses("agent:dina:aa:one")).toBe(true);
    expect(chooses("agent:dina:acp:two")).toBe(true);
  });

  it("isn't there for a coder's chat, on its own harness or another, nor for an agent the roster doesn't describe", () => {
    for (const agent of ["robin", "undescribed", "unknown"]) {
      const key = `agent:${agent}:acp:one`;
      state.rows = { [key]: { harness: "claude" } };
      expect(chooses(key)).toBe(false);
    }
  });

  it("isn't there on a harness with its own sign-in, on Arc itself, before the record is read, or without a chat", () => {
    state.rows = { "agent:dina:aa:own": { harness: "antigravity" }, "agent:dina:aa:arc": {} };
    expect(chooses("agent:dina:aa:own")).toBe(false);
    expect(chooses("agent:dina:aa:arc")).toBe(false);
    expect(chooses("agent:dina:aa:unread")).toBe(false);
    expect(chooses(null)).toBe(false);
  });

  it("goes by what the runtime says about a harness's sign-in once that is read", () => {
    const chat = { harness: "claude", agentKind: "embedded" as const };
    expect(harnessChatChoosesPool({ ...chat, view: { transportMode: "machine-signed-in" } })).toBe(false);
    expect(harnessChatChoosesPool({ ...chat, view: null })).toBe(true);
  });
});

describe("a link to a chat's settings", () => {
  const KEY = "agent:dina:aa:one";

  it("opens them over the chat, keeping what else the address says", () => {
    const link = linkToChatSettings({ pathname: "/chat/agent/dina/aa/one", search: "?tab=files" }, KEY, "account-pool");
    expect(link.to).toEqual({ pathname: "/chat/agent/dina/aa/one", search: "?tab=files&settings=account-pool" });
    expect(link.state).toBeDefined();
  });

  it.each(["/projects", "/chat/agent/other/aa/two"])("goes to the chat's own address from %s", (pathname) => {
    const link = linkToChatSettings({ pathname, search: "?tab=files" }, KEY, "account-pool");
    expect(link).toEqual({ to: "/chat/agent/dina/aa/one?settings=account-pool" });
  });
});
