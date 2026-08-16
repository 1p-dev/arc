import { describe, expect, it } from "vitest";

import type { FoldClient, FoldProject } from "../../plugin/src/tools/fold-client.js";

import {
  resolveCandidateProject,
  resolveRootPresence,
} from "../../plugin/src/fold-runtime/resolve-candidate.js";

/**
 * A Fold binding stores an immutable project UUID and, alongside it, the slug the
 * source declared. When Fold deletes and recreates a project the stored UUID stops
 * resolving while the slug still does, so the binding is stale rather than dead.
 *
 * Before this pass, `buildInventory` called getProject once with whichever
 * identifier it had and discarded the error, so a stale binding, a genuine
 * deletion, an auth failure and a Fold outage all surfaced as `available: false`
 * with every diagnostic field null. On mai that made 30 pieces of test debris
 * indistinguishable from one live Memory Space whose recall was broken.
 */

const PROJECT: FoldProject = {
  id: "238a7666-b33d-4c5f-b59f-6b479159ad71",
  slug: "coordinator-engram",
  name: "coordinator-engram",
} as unknown as FoldProject;

/** Mirrors the shape FoldApiError throws: a numeric `status` off the response. */
function apiError(status: number, code: string | null = null) {
  return Object.assign(new Error(`Fold API GET /projects/x failed (${status})`), {
    status,
    code,
  });
}

/** Minimal client: resolves only the identifiers it is told about. */
function clientResolving(known: Record<string, FoldProject>, fallbackStatus = 404): FoldClient {
  return {
    getProject: async (idOrSlug: string) => {
      const hit = known[idOrSlug];
      if (hit) return hit;
      throw apiError(fallbackStatus);
    },
  } as unknown as FoldClient;
}

describe("resolveCandidateProject", () => {
  it("resolves a healthy binding by its stored UUID and reports no reason", async () => {
    const result = await resolveCandidateProject({
      client: clientResolving({ [PROJECT.id]: PROJECT }),
      projectRef: PROJECT.id,
      fallbackSlug: "coordinator-engram",
    });

    expect(result.available).toBe(true);
    expect(result.project).toEqual(PROJECT);
    expect(result.reason).toBeNull();
    expect(result.staleRef).toBeNull();
  });

  it("falls back to the source's own slug when the stored UUID has stopped resolving", async () => {
    // The exact mai case: the binding holds 85efb854, Fold has the project at 238a7666.
    const result = await resolveCandidateProject({
      client: clientResolving({ "coordinator-engram": PROJECT }),
      projectRef: "85efb854-11e9-43c8-8e61-634a2addd6da",
      fallbackSlug: "coordinator-engram",
    });

    expect(result.available).toBe(true);
    expect(result.project).toEqual(PROJECT);
    expect(result.reason).toBe("stale_binding");
    // The identifier an operator has to repair, kept so the row is actionable.
    expect(result.staleRef).toBe("85efb854-11e9-43c8-8e61-634a2addd6da");
  });

  it("reports project_missing when neither the UUID nor the slug resolves", async () => {
    const result = await resolveCandidateProject({
      client: clientResolving({}),
      projectRef: "dead-uuid",
      fallbackSlug: "dead-slug",
    });

    expect(result.available).toBe(false);
    expect(result.project).toBeNull();
    expect(result.reason).toBe("project_missing");
  });

  it("does not try the slug when the stored ref already is that slug", async () => {
    let calls = 0;
    const client = {
      getProject: async () => {
        calls += 1;
        throw apiError(404);
      },
    } as unknown as FoldClient;

    const result = await resolveCandidateProject({
      client,
      projectRef: "same-slug",
      fallbackSlug: "same-slug",
    });

    expect(calls).toBe(1);
    expect(result.reason).toBe("project_missing");
  });

  it("separates an auth failure from a missing project", async () => {
    for (const status of [401, 403]) {
      const result = await resolveCandidateProject({
        client: clientResolving({}, status),
        projectRef: PROJECT.id,
        fallbackSlug: "coordinator-engram",
      });

      expect(result.available).toBe(false);
      expect(result.reason).toBe("auth_failed");
    }
  });

  it("reports a Fold outage as endpoint_unavailable, never as a missing project", async () => {
    // The distinction that matters most: an outage must not read as though every
    // project on the instance had been deleted.
    const down = {
      getProject: async () => {
        throw new Error("fetch failed: ECONNREFUSED");
      },
    } as unknown as FoldClient;

    const result = await resolveCandidateProject({
      client: down,
      projectRef: PROJECT.id,
      fallbackSlug: "coordinator-engram",
    });

    expect(result.available).toBe(false);
    expect(result.reason).toBe("endpoint_unavailable");
  });

  it("reports a 5xx as endpoint_unavailable rather than a missing project", async () => {
    const result = await resolveCandidateProject({
      client: clientResolving({}, 503),
      projectRef: PROJECT.id,
      fallbackSlug: null,
    });

    expect(result.available).toBe(false);
    expect(result.reason).toBe("endpoint_unavailable");
  });

  it("gives a row with no client an explicit reason instead of falling through", async () => {
    const result = await resolveCandidateProject({
      client: null,
      projectRef: PROJECT.id,
      fallbackSlug: "coordinator-engram",
    });

    expect(result.available).toBe(false);
    expect(result.project).toBeNull();
    expect(result.reason).toBe("endpoint_unavailable");
  });
});

describe("resolveRootPresence", () => {
  const yes = () => true;
  const no = () => false;

  it("reports a local root that still holds content", () => {
    expect(resolveRootPresence({ provider: "local", rootPath: "/data/x" }, yes)).toBe(true);
  });

  it("reports a local root that has gone", () => {
    // The e2e-* and probe debris on a dev box: binding dead, content dead too.
    expect(resolveRootPresence({ provider: "local", rootPath: "/data/gone" }, no)).toBe(false);
  });

  it("declines to judge a remote-backed project", () => {
    // A github/gitlab source has no local root; checking one would be meaningless,
    // and a stalled network mount would block the inventory.
    expect(resolveRootPresence({ provider: "github", rootPath: "/data/x" }, yes)).toBeNull();
  });

  it("declines to judge a source with no root path", () => {
    expect(resolveRootPresence({ provider: "local", rootPath: null }, yes)).toBeNull();
    expect(resolveRootPresence({ provider: "local", rootPath: "   " }, yes)).toBeNull();
  });

  it("treats an unreadable root as unknown rather than absent", () => {
    const boom = () => {
      throw new Error("EACCES");
    };
    expect(resolveRootPresence({ provider: "local", rootPath: "/data/x" }, boom)).toBeNull();
  });
});
