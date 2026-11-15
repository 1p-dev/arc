/** @vitest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: vi.fn(),
}));

import { useSearch, type SearchQueryResult } from "@/gateway/jobsApi";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function response(id: string, total: number) {
  return {
    ok: true as const,
    payload: {
      hits: [{ id, type: "session", title: id, body: id, source_id: id }],
      query: "refund",
      processingTimeMs: 1,
      estimatedTotalHits: total,
    } satisfies SearchQueryResult,
  };
}

beforeEach(() => {
  state.request.mockReset();
});

describe("useSearch project scope snapshots", () => {
  it("hides cached hits and counts synchronously across project, All, and another project", async () => {
    const projectA = deferred<ReturnType<typeof response>>();
    const allProjects = deferred<ReturnType<typeof response>>();
    const projectB = deferred<ReturnType<typeof response>>();
    state.request
      .mockImplementationOnce(() => projectA.promise)
      .mockImplementationOnce(() => allProjects.promise)
      .mockImplementationOnce(() => projectB.promise);

    const { result, rerender } = renderHook(
      ({ projectId }: { projectId?: string }) => useSearch({
        query: "refund",
        projectId,
        debounceMs: 0,
      }),
      { initialProps: { projectId: "project-a" as string | undefined } },
    );

    await waitFor(() => expect(state.request).toHaveBeenCalledTimes(1));
    expect(state.request.mock.calls[0]).toEqual([
      "search.query",
      expect.objectContaining({ q: "refund", projectId: "project-a" }),
    ]);
    projectA.resolve(response("project-a-hit", 9));
    await waitFor(() => {
      expect(result.current.results?.hits.map((hit) => hit.id)).toEqual(["project-a-hit"]);
      expect(result.current.results?.estimatedTotalHits).toBe(9);
      expect(result.current.loading).toBe(false);
    });

    rerender({ projectId: undefined });

    expect(result.current.results).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(state.request).toHaveBeenCalledTimes(2));
    expect(state.request.mock.calls[1]).toEqual([
      "search.query",
      expect.objectContaining({ q: "refund", projectId: undefined }),
    ]);

    allProjects.resolve(response("all-projects-hit", 20));
    await waitFor(() => {
      expect(result.current.results?.hits.map((hit) => hit.id)).toEqual(["all-projects-hit"]);
      expect(result.current.results?.estimatedTotalHits).toBe(20);
      expect(result.current.loading).toBe(false);
    });

    rerender({ projectId: "project-b" });

    expect(result.current.results).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(state.request).toHaveBeenCalledTimes(3));
    expect(state.request.mock.calls[2]).toEqual([
      "search.query",
      expect.objectContaining({ q: "refund", projectId: "project-b" }),
    ]);

    projectB.resolve(response("project-b-hit", 2));
    await act(async () => {
      await projectB.promise;
    });
    await waitFor(() => {
      expect(result.current.results?.hits.map((hit) => hit.id)).toEqual(["project-b-hit"]);
      expect(result.current.results?.estimatedTotalHits).toBe(2);
      expect(result.current.loading).toBe(false);
    });
  });

  it("hides cached hits synchronously when only the scope tab (type) changes", async () => {
    // Regression for a flash of the previous tab's zero/non-zero result
    // state when clicking between scope tabs (Chats/Jobs/Agents/Files) on
    // an unchanged query and project -- only `type` changes here.
    const filesReq = deferred<ReturnType<typeof response>>();
    const chatsReq = deferred<ReturnType<typeof response>>();
    state.request
      .mockImplementationOnce(() => filesReq.promise)
      .mockImplementationOnce(() => chatsReq.promise);

    const { result, rerender } = renderHook(
      ({ type }: { type?: string }) => useSearch({ query: "goop", type, debounceMs: 0 }),
      { initialProps: { type: "workspace_file" as string | undefined } },
    );

    await waitFor(() => expect(state.request).toHaveBeenCalledTimes(1));
    filesReq.resolve(response("files-hit", 0));
    await waitFor(() => {
      expect(result.current.results?.hits.map((hit) => hit.id)).toEqual(["files-hit"]);
      expect(result.current.loading).toBe(false);
    });

    // Click the Chats tab: type changes, query and project do not.
    rerender({ type: "session" });

    // The Files tab's hit must not leak into this render under the Chats
    // scope -- it should read as "loading", not as "zero (or stale) Chats
    // results", for the very first render after the tab switch.
    expect(result.current.results).toBeNull();
    expect(result.current.loading).toBe(true);

    await waitFor(() => expect(state.request).toHaveBeenCalledTimes(2));
    expect(state.request.mock.calls[1]).toEqual([
      "search.query",
      expect.objectContaining({ q: "goop", type: "session" }),
    ]);

    chatsReq.resolve(response("chats-hit", 4));
    await waitFor(() => {
      expect(result.current.results?.hits.map((hit) => hit.id)).toEqual(["chats-hit"]);
      expect(result.current.loading).toBe(false);
    });
  });
});

describe("useSearch across queries", () => {
  it("keeps the last answer while a new query runs and names the query it answers, then drops it when the new one fails", async () => {
    const second = deferred<ReturnType<typeof response>>();
    state.request
      .mockImplementationOnce(async () => response("refund-hit", 1))
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(async () => ({ ok: false as const, error: { message: "Search query failed." } }));

    const { result, rerender } = renderHook(
      ({ query }: { query: string }) => useSearch({ query, debounceMs: 0 }),
      { initialProps: { query: "refund" } },
    );
    await waitFor(() => expect(result.current.answeredQuery).toBe("refund"));

    rerender({ query: "zzzz" });
    await waitFor(() => expect(state.request).toHaveBeenCalledTimes(2));
    // The refund hits stay while zzzz is asked, and say which query they belong to.
    expect(result.current.results?.hits.map((hit) => hit.id)).toEqual(["refund-hit"]);
    expect(result.current.answeredQuery).toBe("refund");
    expect(result.current.loading).toBe(true);

    second.resolve(response("zzzz-hit", 0));
    await waitFor(() => expect(result.current.answeredQuery).toBe("zzzz"));

    rerender({ query: "yyyy" });
    await waitFor(() => expect(result.current.error).toBe("Search failed"));
    // A failure leaves no hits of an earlier query under it.
    expect(result.current.results).toBeNull();
    expect(result.current.answeredQuery).toBeNull();
  });

  it("drops an answer still in flight when the query is cleared", async () => {
    const inFlight = deferred<ReturnType<typeof response>>();
    state.request.mockImplementationOnce(() => inFlight.promise);

    const { result, rerender } = renderHook(
      ({ query }: { query: string }) => useSearch({ query, debounceMs: 0 }),
      { initialProps: { query: "refund" } },
    );
    await waitFor(() => expect(state.request).toHaveBeenCalledTimes(1));

    rerender({ query: "" });
    inFlight.resolve(response("late-hit", 1));
    await act(async () => { await inFlight.promise; });

    expect(result.current.results).toBeNull();
    expect(result.current.loading).toBe(false);
  });
});
