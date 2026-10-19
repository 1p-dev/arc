/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "./client";
import { useJobsApi } from "./jobsApi";
import { GatewayContext } from "./store";

function wrapperFor(request: GatewayClient["request"]) {
  const gateway = { request } as GatewayClient;
  return function Wrapper({ children }: { children: ReactNode }) {
    return <GatewayContext.Provider value={gateway}>{children}</GatewayContext.Provider>;
  };
}

describe("rebuild sidebar cache", () => {
  it("asks the runtime to rebuild from its own store, with no session list through the browser", async () => {
    // The button used to fetch every session with an unbounded sessions.list
    // and post the whole array back to session_index.reindex.
    const request = vi.fn().mockResolvedValue({
      ok: true,
      payload: { ok: true, processed: 1_234, created: 1_234, updated: 0, scanned: 1_234 },
    });
    const { result } = renderHook(() => useJobsApi(), {
      wrapper: wrapperFor(request as GatewayClient["request"]),
    });

    await expect(result.current.reindexSessions()).resolves.toMatchObject({ ok: true, processed: 1_234 });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("session_index.reindex", {});
    expect(request).not.toHaveBeenCalledWith("sessions.list", expect.anything());
  });
});
