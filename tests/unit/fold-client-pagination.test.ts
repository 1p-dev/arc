import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Fold paginates GET /projects (default page = 20). listProjects() used to
// issue one bare GET and silently return page 1 — on the 39-project
// ai.host.example.com tenant the orphan sweep, the UI project picker and the
// context-source sync all saw only the first 20 (live-verified 2026-07-04).
// listProjects now pages through until `total` is reached.

const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const k of ["FOLD_URL", "FOLD_TOKEN"]) savedEnv[k] = process.env[k];
  process.env.FOLD_URL = "http://fold.test.invalid:3030";
  process.env.FOLD_TOKEN = "test-token";
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe("FoldClient.listProjects pagination", () => {
  it("pages through /projects until total is reached", async () => {
    const TOTAL = 130; // 100 + 30 with pageSize 100
    const all = Array.from({ length: TOTAL }, (_, i) => ({
      id: `id-${i}`, slug: `p-${i}`, name: `P${i}`, provider: "local",
      root_path: `/data/workspaces/p-${i}`, memory_count: 0, include: ["**/*"], exclude: [],
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    }));
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const u = new URL(String(url));
      calls.push(u.search);
      const limit = Number(u.searchParams.get("limit") ?? 20);
      const offset = Number(u.searchParams.get("offset") ?? 0);
      return jsonResponse({ projects: all.slice(offset, offset + limit), total: TOTAL });
    });

    const { FoldClient } = await import("../../easyclaw/src/knowledge/fold-client.js");
    const client = new FoldClient(process.env.FOLD_URL!, process.env.FOLD_TOKEN!);
    const res = await client.listProjects();
    expect(res.total).toBe(TOTAL);
    expect(res.projects).toHaveLength(TOTAL);
    expect(res.projects[0].slug).toBe("p-0");
    expect(res.projects[TOTAL - 1].slug).toBe(`p-${TOTAL - 1}`);
    expect(calls.length).toBe(2); // 100 + 30
  });
});
