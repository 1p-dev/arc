import { describe, expect, it, vi } from "vitest";
import { FoldApiError } from "../knowledge/fold-client.js";
import { queueCatchupFoldReindexes } from "./workspace-watcher.js";

/**
 * A workspace bound to a Fold project that was deleted: the watcher's catch-up
 * reindex used to fail on it at every retry step for as long as the gateway
 * ran. Fold's own "Project not found" ends that; anything else is still a
 * failure that is retried.
 */

const ENDPOINT = "https://fold.example.test";
const GONE = "11111111-1111-4111-8111-111111111111";
const LIVE = "22222222-2222-4222-8222-222222222222";

const projectNotFound = (projectId: string) =>
  new FoldApiError({ status: 404, method: "GET", path: `/projects/${projectId}/stats`, message: "Project not found" });

function setup(reindex: (projectId: string) => Promise<unknown>) {
  const goneProjects = new Set<string>();
  const markMissing = vi.fn();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const reindexSpy = vi.fn(reindex);
  const run = (projectIds: string[], endpointUrl = ENDPOINT) =>
    queueCatchupFoldReindexes({ projectIds, endpointUrl, reindex: reindexSpy, goneProjects, markMissing, logger });
  return { run, reindexSpy, markMissing, logger, goneProjects };
}

describe("watcher catch-up reindex and a Fold project that no longer exists", () => {
  it("counts a gone project as handled, marks its source missing, logs once, and skips it afterwards", async () => {
    const t = setup(async (projectId) => {
      if (projectId === GONE) {
        throw projectNotFound(projectId);
      }
      return { job_id: "j" };
    });

    expect(await t.run([GONE, LIVE])).toBe(true);
    expect(t.markMissing).toHaveBeenCalledTimes(1);
    expect(t.markMissing).toHaveBeenCalledWith(GONE, ENDPOINT);
    expect(t.logger.warn).toHaveBeenCalledTimes(1);
    expect(String(t.logger.warn.mock.calls[0]?.[0])).toContain(`project=${GONE} no longer exists (404)`);

    // The next catch-up does not call Fold for it again, and says nothing more.
    t.reindexSpy.mockClear();
    expect(await t.run([GONE, LIVE])).toBe(true);
    expect(t.reindexSpy.mock.calls.map(([projectId]) => projectId)).toEqual([LIVE]);
    expect(t.markMissing).toHaveBeenCalledTimes(1);
    expect(t.logger.warn).toHaveBeenCalledTimes(1);
  });

  it("asks again for the same project id on another endpoint: one Fold's answer says nothing about another", async () => {
    const t = setup(async (projectId) => {
      throw projectNotFound(projectId);
    });
    await t.run([GONE]);
    t.reindexSpy.mockClear();
    expect(await t.run([GONE], "https://other-fold.example.test")).toBe(true);
    expect(t.reindexSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an outage", new TypeError("fetch failed")],
    ["a server error", new FoldApiError({ status: 500, method: "GET", path: `/projects/${GONE}/stats` })],
    [
      "a 404 that is not Fold's project answer (a route an older Fold lacks)",
      new FoldApiError({ status: 404, method: "GET", path: `/projects/${GONE}/stats`, message: "Not Found" }),
    ],
  ])("still treats %s as a failure to retry, and marks nothing", async (_what, error) => {
    const t = setup(async () => {
      throw error;
    });
    expect(await t.run([GONE])).toBe(false);
    expect(t.markMissing).not.toHaveBeenCalled();
    expect(t.goneProjects.size).toBe(0);
    expect(String(t.logger.warn.mock.calls[0]?.[0])).toContain("catch-up incremental reindex failed");

    // ...and the next catch-up tries it again.
    t.reindexSpy.mockClear();
    await t.run([GONE]);
    expect(t.reindexSpy).toHaveBeenCalledTimes(1);
  });

  it("a failure to mark the source never turns a gone project back into a retry", async () => {
    const t = setup(async (projectId) => {
      throw projectNotFound(projectId);
    });
    t.markMissing.mockImplementation(() => {
      throw new Error("database is locked");
    });
    expect(await t.run([GONE])).toBe(true);
  });
});
