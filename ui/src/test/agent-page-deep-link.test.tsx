/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useAgentPageTabs } from "@/pages/agents/use-agent-page-tabs";
import { AGENT_PAGE_TABS, agentPageLocation, agentTabLabel } from "@/pages/agents/agent-page-subtabs";

/**
 * A deep link into the agent page opens the tab and sub-tab it names, even when
 * it is rendered before the page knows the agent's tabs.
 *
 * An agent the roster has not described yet shows only Info and Projects, so on
 * the dev instance `/agents/agent-test-1/advanced/voice` opened on Info and
 * stayed there once Advanced arrived, with the URL still naming Advanced/Voice.
 * The permission card's `/agents/<id>/settings/permissions` link is the same
 * kind of deep link. Voice and Permissions now live under Settings.
 */
type Tab = "Info" | "Skills" | "Settings" | "Projects" | "Advanced";
const UNDESCRIBED: Tab[] = ["Info", "Projects"];
const LOCAL: Tab[] = ["Info", "Skills", "Settings", "Projects", "Advanced"];

function renderTabs(initial: { urlTab: string | null; urlSubTab: string | null; tabs: Tab[] }) {
  return renderHook(
    (props: { urlTab: string | null; urlSubTab: string | null; tabs: Tab[] }) =>
      useAgentPageTabs<Tab>({ ...props, fallback: "Info" }),
    { initialProps: initial },
  );
}

describe("a deep link into the agent page", () => {
  it("opens Settings > Voice once the agent's tabs arrive", () => {
    const { result, rerender } = renderTabs({ urlTab: "settings", urlSubTab: "voice", tabs: UNDESCRIBED });
    expect(result.current.topTab).toBe("Info");

    rerender({ urlTab: "settings", urlSubTab: "voice", tabs: LOCAL });

    expect(result.current.topTab).toBe("Settings");
    expect(result.current.settingsSubTab).toBe("voice");
  });

  it("opens the permission card's link on Settings > Permissions", () => {
    const { result, rerender } = renderTabs({ urlTab: "settings", urlSubTab: "permissions", tabs: UNDESCRIBED });
    rerender({ urlTab: "settings", urlSubTab: "permissions", tabs: LOCAL });
    expect(result.current.topTab).toBe("Settings");
    expect(result.current.settingsSubTab).toBe("permissions");
  });

  it("opens straight away when the tabs are already known", () => {
    const { result } = renderTabs({ urlTab: "settings", urlSubTab: "voice", tabs: LOCAL });
    expect(result.current.topTab).toBe("Settings");
    expect(result.current.settingsSubTab).toBe("voice");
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
      useAgentPageTabs<Tab>({ urlTab: "info", urlSubTab: "voice", tabs: ["Settings"], fallback: "Info", reserved: { tab: "Settings" } }),
    );
    expect(result.current.topTab).toBe("Settings");
    expect(result.current.settingsSubTab).toBe("models");
  });

  it("is how the agent page reads its tabs", () => {
    const page = readFileSync("src/pages/AgentDetail.tsx", "utf8");
    expect(page).toContain("useAgentPageTabs<AgentTab>({");
    expect(page).not.toMatch(/useState<AgentTab>\(/);
    expect(page).not.toMatch(/useState<AdvancedSubTab>\(/);
    expect(page).not.toMatch(/useState<SettingsSubTab>\(/);
    // Old /advanced/<section> links are read in their new place first.
    expect(page).toContain("agentPageLocation(");
  });
});

describe("the agent page's menu", () => {
  it("runs the agent's own tab, Workspace, Skills, Settings, Projects, Advanced, with no Task tab", () => {
    expect([...AGENT_PAGE_TABS]).toEqual(["Info", "Workspace", "Skills", "Settings", "Projects", "Advanced"]);
    expect(AGENT_PAGE_TABS).not.toContain("Task" as never);
  });

  it("labels the first tab with the agent's name, the rest with their own", () => {
    expect(agentTabLabel("Info", "Mai")).toBe("Mai");
    expect(agentTabLabel("Settings", "Mai")).toBe("Settings");
  });

  it("opens an old /task link on the first tab", () => {
    const { result } = renderHook(() =>
      useAgentPageTabs<(typeof AGENT_PAGE_TABS)[number]>({ ...agentPageLocation("task", null), tabs: AGENT_PAGE_TABS, fallback: "Info" }),
    );
    expect(result.current.topTab).toBe("Info");
  });
});
