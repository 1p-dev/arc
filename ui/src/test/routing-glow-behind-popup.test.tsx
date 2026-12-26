/** @vitest-environment jsdom */

/** The glow round the routing page's "Configure Now" card stands still while a rule's pop-up blurs the page behind it. */

import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutingSection } from "@/components/settings/RoutingSection";
import { GatewayContext } from "@/gateway/store";

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Main" }],
  useConnectedModels: () => ({ models: [], providers: [] }),
  refreshConnectedModels: vi.fn(),
}));
vi.mock("@/gateway/accountPools", () => ({
  DEFAULT_POOL_ID: "default",
  DEFAULT_POOL_NAME: "Default Pool",
  useAccountPools: () => ({ pools: [] }),
}));
vi.mock("@/gateway/modelPurposesApi", () => ({ useModelPurposes: () => ({ purposes: null }) }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinitions: vi.fn(),
  useSiteAssist: () => ({ isOpen: false }),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistPromptButton: ({ children }: { children?: React.ReactNode }) => <button type="button">{children}</button>,
}));

const RULE = {
  id: "sample-rule",
  when: [{ provider: "agent", value: "main" }],
  use: { models: ["sample-provider/sample-model"] },
};

function makeGateway() {
  return {
    status: "connected",
    on: () => () => {},
    onStatus: () => () => {},
    request: vi.fn(async (method: string) => {
      if (method === "routing.get") return { ok: true, payload: { table: { rules: [RULE] } } };
      if (method === "routing.providers") {
        return { ok: true, payload: { providers: [{ id: "agent", label: "Agent", options: "agents" }], roles: [] } };
      }
      if (method === "routing.test") return { ok: true, payload: { route: { fallbacks: [], source: "default" } } };
      return { ok: true, payload: {} };
    }),
  };
}

afterEach(cleanup);

describe("the routing page's glow", () => {
  it.each([
    ["a rule is edited", "Edit rule"],
    ["a rule is about to be deleted", "Delete rule"],
  ])("stands still while %s, and turns again after", async (_case, title) => {
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/routing"]}>
        <GatewayContext.Provider value={makeGateway() as never}>
          <RoutingSection viewMode="chat-and-rules" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    const open = await screen.findByTitle(title);
    const glow = container.querySelector(".search-border-glow");
    expect(glow).not.toBeNull();
    expect(glow).not.toHaveAttribute("data-glow-paused");

    fireEvent.click(open);
    expect(glow).toHaveAttribute("data-glow-paused");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(glow).not.toHaveAttribute("data-glow-paused");
  });

  it("is paused by the stylesheet, after the rule that starts it", () => {
    const css = readFileSync(path.join(process.cwd(), "src/index.css"), "utf8");
    const starts = css.indexOf("animation: border-rotate 2.5s linear infinite;");
    const pauses = css.search(/\.search-border-glow\[data-glow-paused\]::after \{\s*animation-play-state: paused;/);
    expect(starts).toBeGreaterThan(-1);
    expect(pauses).toBeGreaterThan(starts);
  });
});
