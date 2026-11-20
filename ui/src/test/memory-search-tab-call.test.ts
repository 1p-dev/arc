import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { memorySystemsContextSearch } from "@/monitors/memory-systems";

// The Memories page's Search tab runs the runtime's one operator search, the
// MCP server's memory_search (Frank, 2026-11-20): the space named by its slug
// in `sources`, unranked, so each hit comes back with its score and its ref.
describe("the Memories page's Search tab", () => {
  it("asks the one operator search for one space, unranked, and reads its hits and root", async () => {
    const request = vi.fn(async () => ({
      ok: true,
      payload: {
        text: "results",
        hits: [{ ref: "arc://arc.example.com/m-1/notes/a.md#L1-4", provider: "fold:notes", path: "notes/a.md:1-4", snippet: "s" }],
        indexed_root: "/spaces/notes/memory",
      },
    }));
    const gw = { request } as unknown as GatewayClient;

    const result = await memorySystemsContextSearch(gw, { query: "pricing", slug: "notes" });

    expect(request).toHaveBeenCalledWith("memory_systems.context_search", {
      query: "pricing",
      sources: ["notes"],
      raw: true,
    });
    expect(result.hits[0]?.ref).toBe("arc://arc.example.com/m-1/notes/a.md#L1-4");
    expect(result.indexedRoot).toBe("/spaces/notes/memory");
  });
});
