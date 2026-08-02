/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "./client";
import { useJobsApi, useSearch } from "./jobsApi";
import { GatewayContext } from "./store";

function wrapperFor(request: GatewayClient["request"]) {
  const gateway = { request } as GatewayClient;
  return function Wrapper({ children }: { children: ReactNode }) {
    return <GatewayContext.Provider value={gateway}>{children}</GatewayContext.Provider>;
  };
}

describe("search query failures", () => {
  it("rejects a failed gateway response instead of returning an empty result", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "search_query_failed", message: "connect ECONNREFUSED" },
    });
    const { result } = renderHook(() => useJobsApi(), {
      wrapper: wrapperFor(request as GatewayClient["request"]),
    });

    await expect(result.current.searchQuery({ q: "offline marker" })).rejects.toThrow(
      "connect ECONNREFUSED",
    );
  });

  it("surfaces a stopped search service through the search hook", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "search_query_failed", message: "connect ECONNREFUSED" },
    });
    const { result } = renderHook(
      () => useSearch({ query: "offline marker", debounceMs: 0 }),
      { wrapper: wrapperFor(request as GatewayClient["request"]) },
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
      expect(result.current.error).toBe("Search failed");
    });
    expect(result.current.results).toBeNull();
    expect(request).toHaveBeenCalledWith("search.query", {
      q: "offline marker",
      type: undefined,
      filter: undefined,
      sort: undefined,
      limit: 25,
      projectId: undefined,
    });
  });

  it("keeps a successful empty search distinct from an outage", async () => {
    const emptyResult = { hits: [], query: "no matches", processingTimeMs: 2 };
    const request = vi.fn().mockResolvedValue({ ok: true, payload: emptyResult });
    const { result } = renderHook(
      () => useSearch({ query: "no matches", debounceMs: 0 }),
      { wrapper: wrapperFor(request as GatewayClient["request"]) },
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
      expect(result.current.results).toEqual(emptyResult);
    });
    expect(result.current.error).toBeNull();
  });
});
