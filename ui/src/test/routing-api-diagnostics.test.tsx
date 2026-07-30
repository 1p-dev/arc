import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { useRoutingApi } from "@/gateway/routing";
import { GatewayContext } from "@/gateway/store";

const warning = {
  severity: "warning" as const,
  code: "shadowed_rule",
  message: "A later rule is shadowed.",
  ruleId: "later",
  ruleIndex: 1,
};

function useTestRoutingApi() {
  return useRoutingApi();
}

function renderApi(request: ReturnType<typeof vi.fn>) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <GatewayContext.Provider value={{ request } as never}>{children}</GatewayContext.Provider>
  );
  return renderHook(useTestRoutingApi, { wrapper }).result.current;
}

describe("useRoutingApi diagnostics", () => {
  it("preserves diagnostics returned by get and set", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        payload: { table: {}, unavailable: [], diagnostics: [warning] },
      })
      .mockResolvedValueOnce({ ok: true, payload: { ok: true, diagnostics: [warning] } });
    const api = renderApi(request);

    await expect(api.getRouting()).resolves.toMatchObject({ diagnostics: [warning] });
    await expect(api.setTable({})).resolves.toEqual({ diagnostics: [warning] });
  });

  it("attaches diagnostics to rejected routing.set calls", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: false,
      payload: { ok: false, diagnostics: [warning] },
      error: { message: "routing table has semantic errors", details: { diagnostics: [warning] } },
    });
    const api = renderApi(request);

    await expect(api.setTable({})).rejects.toMatchObject({
      message: "routing table has semantic errors",
      diagnostics: [warning],
    });
  });
});
