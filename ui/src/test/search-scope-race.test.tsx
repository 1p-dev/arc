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
