/** @vitest-environment jsdom */

/**
 * Which harness a chat runs on, and whether it is a harness chat at all: from the chat's own record, whatever its key,
 * and from the agent only while a harness agent's chat has no record yet.
 */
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
  ],
}));

import { useChatHarness, useIsHarnessChat } from "@/lib/harness-chat";

const ORDINARY = "agent:dina:aa:one";
const CODER = "agent:robin:acp:two";
const CODER_ON_ARC = "agent:robin:aa:three";

const harnessOf = (key: string | null) => renderHook(() => useChatHarness(key)).result.current;
const isHarness = (key: string | null) => renderHook(() => useIsHarnessChat(key)).result.current;

beforeEach(() => {
  state.rows = {};
});

describe("the harness a chat runs on", () => {
  it("is the one its record names, on an ordinary key as well", () => {
    state.rows = { [ORDINARY]: { harness: "claude" }, [CODER]: { harness: "antigravity" } };
    expect(harnessOf(ORDINARY)).toBe("claude");
    expect(isHarness(ORDINARY)).toBe(true);
    expect(harnessOf(CODER)).toBe("antigravity");
    expect(isHarness(CODER)).toBe(true);
  });

  it("is none for a chat on Arc, one not read yet, and no chat", () => {
    state.rows = { [ORDINARY]: {} };
    expect(harnessOf(ORDINARY)).toBeNull();
    expect(isHarness(ORDINARY)).toBe(false);
    expect(harnessOf("agent:dina:aa:unread")).toBeNull();
    expect(isHarness("agent:dina:aa:unread")).toBe(false);
    expect(harnessOf(null)).toBeNull();
    expect(isHarness(null)).toBe(false);
  });

  it("goes by the agent only for a harness agent's own key", () => {
    expect(isHarness(CODER)).toBe(true);
    expect(harnessOf(CODER)).toBeNull();
    expect(isHarness(CODER_ON_ARC)).toBe(false);
  });
});
