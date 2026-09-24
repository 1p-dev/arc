/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useAgentPageTabs } from "@/pages/agents/use-agent-page-tabs";

/**
 * A deep link into the agent page opens the tab and sub-tab it names, even when
 * it is rendered before the page knows the agent's tabs.
 *
 * An agent the roster has not described yet shows only Info and Projects, so on
 * the dev instance `/agents/agent-test-1/advanced/voice` opened on Info and
 * stayed there once Advanced arrived, with the URL still naming Advanced/Voice.
 * The permission card's `/agents/<id>/advanced/permissions` link is the same
 * kind of deep link.
 */
type Tab = "Info" | "Skills" | "Projects" | "Advanced";
const UNDESCRIBED: Tab[] = ["Info", "Projects"];
const LOCAL: Tab[] = ["Info", "Skills", "Projects", "Advanced"];

function renderTabs(initial: { urlTab: string | null; urlSubTab: string | null; tabs: Tab[] }) {
  return renderHook(
    (props: { urlTab: string | null; urlSubTab: string | null; tabs: Tab[] }) =>
      useAgentPageTabs<Tab>({ ...props, fallback: "Info" }),
    { initialProps: initial },
  );
}

describe("a deep link into the agent page", () => {
  it("opens Advanced > Voice once the agent's tabs arrive", () => {
    const { result, rerender } = renderTabs({ urlTab: "advanced", urlSubTab: "voice", tabs: UNDESCRIBED });
    expect(result.current.topTab).toBe("Info");

    rerender({ urlTab: "advanced", urlSubTab: "voice", tabs: LOCAL });

    expect(result.current.topTab).toBe("Advanced");
    expect(result.current.advancedSubTab).toBe("voice");
  });

  it("opens the permission card's link on Advanced > Permissions", () => {
    const { result, rerender } = renderTabs({ urlTab: "advanced", urlSubTab: "permissions", tabs: UNDESCRIBED });
    rerender({ urlTab: "advanced", urlSubTab: "permissions", tabs: LOCAL });
    expect(result.current.topTab).toBe("Advanced");
    expect(result.current.advancedSubTab).toBe("permissions");
  });

  it("opens straight away when the tabs are already known", () => {
    const { result } = renderTabs({ urlTab: "advanced", urlSubTab: "voice", tabs: LOCAL });
    expect(result.current.topTab).toBe("Advanced");
    expect(result.current.advancedSubTab).toBe("voice");
  });

  it("follows the URL when it changes afterwards", () => {
    const { result, rerender } = renderTabs({ urlTab: null, urlSubTab: null, tabs: LOCAL });
    expect(result.current.topTab).toBe("Info");
    rerender({ urlTab: "advanced", urlSubTab: "tools", tabs: LOCAL });
    expect(result.current.topTab).toBe("Advanced");
    expect(result.current.advancedSubTab).toBe("tools");
  });

  it("keeps a reserved agent on its one tab and sub-tab", () => {
    const { result } = renderHook(() =>
      useAgentPageTabs<Tab>({ urlTab: "info", urlSubTab: "voice", tabs: ["Advanced"], fallback: "Info", reserved: { tab: "Advanced" } }),
    );
    expect(result.current.topTab).toBe("Advanced");
    expect(result.current.advancedSubTab).toBe("models");
  });

  it("is how the agent page reads its tabs", () => {
    const page = readFileSync("src/pages/AgentDetail.tsx", "utf8");
    expect(page).toContain("useAgentPageTabs<AgentTab>({");
    expect(page).not.toMatch(/useState<AgentTab>\(/);
    expect(page).not.toMatch(/useState<AdvancedSubTab>\(/);
  });
});
