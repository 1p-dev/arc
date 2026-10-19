import { describe, expect, it, vi } from "vitest";

vi.mock("../../workspaces/manager.js", () => ({
  getAgentWorkspaceIdSync: () => undefined,
  // The flows search waits on this first; never settling, it outlasts any deadline.
  workspaceGetDefault: () => new Promise(() => {}),
}));
vi.mock("../../search/search-indexer.js", () => ({ querySearchIndex: vi.fn() }));
vi.mock("../../flowdown/search.js", () => ({ searchFlows: () => [] }));

const { createFilesSearchTool } = await import("./files-search.js");

/**
 * files_search had a private copy of the context search's timeout helper and
 * recognized its own TimeoutError by instanceof. It now uses infra/timeout.ts,
 * and a provider that outlasts the call's timeout still reads "timed out".
 */
describe("files_search provider timeout", () => {
  it("reports a provider that outlasts its timeout as timed out, with the budget", async () => {
    const tool = createFilesSearchTool("agent-1", "/workspace");
    const output = await tool.execute("call-1", { keywords: "roadmap", timeout: 20 });

    expect(output).toContain("[flows] timed out (20ms)");
    expect(output).toContain("1 error(s)");
  });
});
