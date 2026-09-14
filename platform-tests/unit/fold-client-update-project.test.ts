import { afterEach, describe, expect, it, vi } from "vitest";

import { FoldClient } from "../../runtime/src/knowledge/fold-client.js";

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

// Fold's route table is `.route("/:id", put(update_project).delete(delete_project))`
// and its UpdateProjectRequest fields are all optional, so PUT with one field
// is a partial update. PATCH answers 405 and did on mai (#730 sweep, 2026-09-14).
describe("FoldClient.updateProject", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends PUT with only the fields given", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? "GET",
        path: new URL(String(url)).pathname,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      });
      return jsonResponse({ id: "p1", slug: "p1", name: "One", exclude: ["captures/**"] });
    });
    const client = new FoldClient("https://fold.example.test", "test-token");

    await client.updateProject("p1", { exclude: ["captures/**"] });

    expect(calls).toEqual([{ method: "PUT", path: "/projects/p1", body: { exclude: ["captures/**"] } }]);
  });
});
