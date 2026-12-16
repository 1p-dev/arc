/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ team: null as unknown }));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Mia" }, { id: "general", name: "General" }],
}));
vi.mock("@/hooks/useSessionTeam", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useSessionTeam")>()),
  useSessionTeam: () => ({ team: state.team, loading: false, invalidate: () => {} }),
}));
import { AgentSlider } from "@/components/chat/AgentSlider";

const LEAD = "agent:main:aa:3c11027e-46d8-415b-aa98-fffb03fb97ad";
const HELPER = "agent:general:subagent:a2a-7a4acbb5-b5d7-4f88-b759-1c00079430bd";
const leadRow = { key: LEAD, sessionId: "45182732", agentId: "main", childKeys: [] as string[], role: "root", depth: 0, status: "done", startedAt: 1789472332983, endedAt: 1789472342898, runtimeMs: 9915, rootKey: LEAD, lastActiveAt: "2026-09-15T11:39:02.893Z", messageCount: 14 };
const helperRow = { key: HELPER, sessionId: "6a5ae1c9", agentId: "general", parentKey: LEAD, parentRelation: "spawnedBy", childKeys: [] as string[], role: "child", depth: 1, label: "team-chat-main-9535a455", status: "done", startedAt: 1789472309101, endedAt: 1789472349610, runtimeMs: 40509, rootKey: LEAD, lastActiveAt: "2026-09-15T12:55:48.621Z", messageCount: 14 };

afterEach(() => cleanup());

describe("the strip with the payloads mai returned on 2026-09-15", () => {
  it("helper page: shows the lead's face", () => {
    state.team = { rootKey: LEAD, depthMax: 1, leads: [leadRow], current: helperRow, helpers: { active: [], moreCount: 0 }, totalHelpers: 0 };
    render(<MemoryRouter><AgentSlider sessionKey={HELPER} /></MemoryRouter>);
    const group = screen.getByRole("group", { name: "Agents in this chat" });
    expect(group.querySelectorAll("button").length).toBeGreaterThan(0);
  });
  it("lead page: shows the helper's face", () => {
    state.team = { rootKey: LEAD, depthMax: 1, leads: [], current: { ...leadRow, childKeys: [HELPER] }, helpers: { active: [helperRow], moreCount: 0 }, totalHelpers: 1 };
    render(<MemoryRouter><AgentSlider sessionKey={LEAD} /></MemoryRouter>);
    const group = screen.getByRole("group", { name: "Agents in this chat" });
    expect(group.querySelectorAll("button").length).toBeGreaterThan(0);
    // Two levels: no map icon on the strip.
    expect(screen.queryByTestId("show-helpers-button")).toBeNull();
  });
  it("three levels: the map icon is on the strip, last in DOM order (the far left of the mirrored row)", () => {
    state.team = { rootKey: LEAD, depthMax: 3, leads: [], current: { ...leadRow, childKeys: [HELPER] }, helpers: { active: [helperRow], moreCount: 0 }, totalHelpers: 1 };
    render(<MemoryRouter><AgentSlider sessionKey={LEAD} /></MemoryRouter>);
    const group = screen.getByRole("group", { name: "Agents in this chat" });
    const buttons = [...group.querySelectorAll("button")];
    const icon = screen.getByTestId("show-helpers-button");
    expect(buttons[buttons.length - 1]).toBe(icon);
    // The strip's own button opens the organisation pop-up ("What's happening").
    expect(icon.getAttribute("aria-label")).toBe("What's happening");
  });
});
