/**
 * The routing page's "Default rules": the built-in background jobs routing.get
 * answers (runtime routing/needs.ts), read-only, each saying that the
 * operator's own rule wins, with an Override that starts one.
 */
import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { DefaultRulesList } from "@/components/settings/RoutingSection";
import { type DefaultRoutingRule, useRoutingApi } from "@/gateway/routing";
import { GatewayContext } from "@/gateway/store";

const DEFAULTS: DefaultRoutingRule[] = [
  { id: "surface:fold", job: "Fold's file summaries", need: "cheap", surface: "fold", overriddenBy: "fold-pick" },
  { id: "scope:search-ranking", job: "context_search's result ranking", need: "fast", scope: "search-ranking" },
];

describe("the routing page's default rules", () => {
  it("list each job with its condition and need, and say the operator's rule wins", () => {
    render(<DefaultRulesList defaultRules={DEFAULTS} saving={false} onOverride={() => {}} />);
    const fold = screen.getByTestId("default-rule-surface:fold");
    expect(fold.textContent).toContain("Surface is Fold");
    expect(fold.textContent).toContain("Cheap");
    expect(fold.textContent).toContain('Overridden by your rule "fold-pick"');
    const ranking = screen.getByTestId("default-rule-scope:search-ranking");
    expect(ranking.textContent).toContain("Scope is Search ranking");
    expect(ranking.textContent).toContain("Fast");
    expect(ranking.textContent).toContain("Your own rule for this job wins");
  });

  it("start a rule of the operator's own from Override", () => {
    const onOverride = vi.fn();
    render(<DefaultRulesList defaultRules={DEFAULTS} saving={false} onOverride={onOverride} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Override" })[1]);
    expect(onOverride).toHaveBeenCalledWith(DEFAULTS[1]);
  });

  it("show nothing when the runtime sends no default rules", () => {
    const { container } = render(<DefaultRulesList defaultRules={[]} saving={false} onOverride={() => {}} />);
    expect(container.textContent).toBe("");
  });

  it("come from routing.get, and an older runtime's answer without them reads as none", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, payload: { table: {}, defaultRules: DEFAULTS } })
      .mockResolvedValueOnce({ ok: true, payload: { table: {} } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={{ request } as never}>{children}</GatewayContext.Provider>
    );
    const api = renderHook(() => useRoutingApi(), { wrapper }).result.current;
    await expect(api.getRouting()).resolves.toMatchObject({ defaultRules: DEFAULTS });
    await expect(api.getRouting()).resolves.toMatchObject({ defaultRules: [] });
  });
});
