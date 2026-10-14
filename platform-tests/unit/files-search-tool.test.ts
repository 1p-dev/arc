/**
 * `files_search`, the sandbox-safe search tool (chunk 20 pins, 2026-08-30).
 *
 * Only the missing-keywords refusal was covered, by the shared result-contract
 * suite. Everything this tool exists FOR was not: it is the deliberately
 * separate, structurally-bounded search for jailed and customer-facing agents,
 * so the invariant that matters is that it can never return a file from a
 * workspace other than the caller's -- including when the caller has no
 * workspace at all, where it must search nothing rather than search everything.
 *
 * The indexer client and the flow search are doubled at the REAL runtime
 * modules, not at their `player-one/plugin-sdk/*` seams, so the same doubles bite
 * after this tool moves and imports them directly.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const querySearchIndex = vi.hoisted(() => vi.fn());
const searchFlows = vi.hoisted(() => vi.fn());
const workspaceIds = vi.hoisted(() => ({ value: null as string | null }));
const defaultWorkspace = vi.hoisted(() => ({ value: null as { localPath?: string } | null }));

vi.mock("../../runtime/src/search/search-indexer.js", () => ({ querySearchIndex }));
vi.mock("../../runtime/src/flowdown/search.js", () => ({ searchFlows }));
vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  getAgentWorkspaceIdSync: () => workspaceIds.value,
  workspaceGetDefault: async () => defaultWorkspace.value,
}));

import { createFilesSearchTool } from "../../runtime/src/agents/tools/files-search.js";

function text(result: unknown): string {
  if (typeof result === "string") return result;
  const structured = result as { content?: Array<{ text: string }> };
  return structured.content?.[0]?.text ?? "";
}

beforeEach(() => {
  querySearchIndex.mockReset().mockResolvedValue({ hits: [], query: "", processingTimeMs: 0 });
  searchFlows.mockReset().mockReturnValue([]);
  workspaceIds.value = "ws-caller";
  defaultWorkspace.value = null;
});

describe("the files_search surface", () => {
  it("pins the tool identity and its prompt-visible bytes", () => {
    const tool = createFilesSearchTool("agent-1");

    expect(tool.name).toBe("files_search");
    expect(tool.label).toBe("Files Search");
    expect(Buffer.byteLength(tool.description, "utf8")).toBe(88);
    expect(Object.keys(tool.parameters.properties)).toEqual(["keywords", "limit", "timeout"]);
    expect(tool.parameters.required).toEqual(["keywords"]);
    // No `sources`, no `providers`, no `types`: the whole point of this tool is
    // that a sandboxed caller cannot widen it. A new parameter here is a change
    // to the jail boundary, not a feature.
  });
});

describe("files_search workspace scoping", () => {
  it("pins the FTS5 query to the caller's own workspace id", async () => {
    workspaceIds.value = "ws-caller";
    await createFilesSearchTool("agent-1").execute("call", { keywords: "invoice" });

    expect(querySearchIndex).toHaveBeenCalledTimes(1);
    const [params] = querySearchIndex.mock.calls[0]!;
    expect(params.filter).toBe('type = "workspace_file" AND workspace_id = "ws-caller"');
    expect(params.q).toBe("invoice");
  });

  it("searches NOTHING rather than everything when the caller has no workspace", async () => {
    // The failure this prevents: an unscoped FTS5 query returns workspace_file
    // hits from every tenant on the instance.
    workspaceIds.value = null;
    const result = await createFilesSearchTool("agent-1").execute("call", { keywords: "invoice" });

    expect(querySearchIndex).not.toHaveBeenCalled();
    expect(text(result)).toContain("(no workspace registered yet)");
  });

  it("strips a quote from the workspace id so it cannot break out of the filter", async () => {
    workspaceIds.value = 'ws" OR 1=1 --';
    await createFilesSearchTool("agent-1").execute("call", { keywords: "x" });

    const [params] = querySearchIndex.mock.calls[0]!;
    expect(params.filter).not.toContain('ws" OR');
    expect(params.filter).toBe('type = "workspace_file" AND workspace_id = "ws OR 1=1 --"');
  });

  it("does not search flows at all without a workspace directory", async () => {
    await createFilesSearchTool("agent-1").execute("call", { keywords: "x" });
    expect(searchFlows).not.toHaveBeenCalled();
  });

  it("searches the caller's flows plus the default workspace as a shared library", async () => {
    defaultWorkspace.value = { localPath: "/srv/default" };
    await createFilesSearchTool("agent-1", "/srv/caller").execute("call", { keywords: "x" });

    expect(searchFlows).toHaveBeenCalledWith(
      "x",
      { agentWorkspacePath: "/srv/caller", globalWorkspacePath: "/srv/default" },
      2,
    );
  });

  it("still searches the caller's own flows when the default workspace cannot be read", async () => {
    defaultWorkspace.value = null;
    await createFilesSearchTool("agent-1", "/srv/caller").execute("call", { keywords: "x" });

    expect(searchFlows).toHaveBeenCalledWith(
      "x",
      { agentWorkspacePath: "/srv/caller", globalWorkspacePath: undefined },
      2,
    );
  });
});

describe("files_search results", () => {
  it("renders a provider-tagged path and a snippet per hit", async () => {
    querySearchIndex.mockResolvedValue({
      hits: [{ workspace_path: "notes/x.md", title: "Invoice notes", body: "long body" }],
      query: "invoice",
      processingTimeMs: 2,
    });
    const result = await createFilesSearchTool("agent-1").execute("call", { keywords: "invoice" });

    expect(text(result)).toContain("[fts5] | notes/x.md");
    expect(text(result)).toContain("Invoice notes");
  });

  it("strips the indexer's highlight markers out of a snippet", async () => {
    querySearchIndex.mockResolvedValue({
      hits: [{ workspace_path: "a.md", hl_body: "an <mark>invoice</mark> total" }],
      query: "invoice",
      processingTimeMs: 1,
    });
    const result = await createFilesSearchTool("agent-1").execute("call", { keywords: "invoice" });

    expect(text(result)).toContain("an invoice total");
    expect(text(result)).not.toContain("<mark>");
  });

  it("falls back to the title as the path, and skips a hit that has neither", async () => {
    querySearchIndex.mockResolvedValue({
      hits: [
        { body: "no path and no title" },
        { title: "titled.md", body: "the title stands in for the path" },
        { workspace_path: "empty.md", title: "", body: "" },
        { workspace_path: "good.md", title: "kept" },
      ],
      query: "x",
      processingTimeMs: 1,
    });
    const result = await createFilesSearchTool("agent-1").execute("call", { keywords: "x" });

    expect(text(result)).toContain("good.md");
    expect(text(result)).toContain("titled.md");
    // Neither path nor title, and a row whose text is empty: both dropped, so
    // the agent never sees a result it cannot open.
    expect(text(result)).not.toContain("no path and no title");
    expect(text(result)).not.toContain("empty.md");
    expect(text(result)).toContain("2 results");
  });

  it("dedupes by path, ignoring a line-range suffix", async () => {
    querySearchIndex.mockResolvedValue({
      hits: [
        { workspace_path: "same.md:12-20", title: "first" },
        { workspace_path: "same.md:40", title: "second" },
        { workspace_path: "other.md", title: "third" },
      ],
      query: "x",
      processingTimeMs: 1,
    });
    const result = await createFilesSearchTool("agent-1").execute("call", { keywords: "x" });

    expect(text(result)).toContain("2 results");
    expect(text(result)).toContain("same.md:12-20");
    expect(text(result)).not.toContain("same.md:40");
  });

  it("caps at seven results by default and honours an explicit limit", async () => {
    const hits = Array.from({ length: 12 }, (_, i) => ({ workspace_path: `f${i}.md`, title: `t${i}` }));
    querySearchIndex.mockResolvedValue({ hits, query: "x", processingTimeMs: 1 });

    const wide = await createFilesSearchTool("agent-1").execute("call", { keywords: "x" });
    expect(text(wide)).toContain("7 results");

    const narrow = await createFilesSearchTool("agent-1").execute("call", { keywords: "x", limit: 2 });
    expect(text(narrow)).toContain("2 results");
  });

  it("reports a provider timeout as its own line and still returns the other provider", async () => {
    querySearchIndex.mockImplementation(() => new Promise(() => {}));
    searchFlows.mockReturnValue([
      { path: "/srv/caller/flows/a.flow.md", description: "A flow", stepNames: ["one"] },
    ]);
    const result = await createFilesSearchTool("agent-1", "/srv/caller")
      .execute("call", { keywords: "x", timeout: 5 });

    expect(text(result)).toContain("[fts5] timed out (5ms)");
    expect(text(result)).toContain("1 error(s)");
    expect(text(result)).toContain("[flows] | /srv/caller/flows/a.flow.md");
  });

  it("describes a flow with no description by its step count", async () => {
    searchFlows.mockReturnValue([
      { path: "/srv/caller/flows/b.flow.md", description: "", stepNames: ["one", "two"] },
    ]);
    const result = await createFilesSearchTool("agent-1", "/srv/caller").execute("call", { keywords: "x" });

    expect(text(result)).toContain("(flow with 2 steps)");
  });

  it("turns a thrown provider error into a tool error, not an exception", async () => {
    querySearchIndex.mockRejectedValue(new Error("indexer exploded"));
    const result = await createFilesSearchTool("agent-1").execute("call", { keywords: "x" });

    // Promise.allSettled means a single failing provider is an error LINE, not
    // a failed call: the other provider's hits still reach the agent.
    expect(text(result)).toContain("[fts5] indexer exploded");
    expect(text(result)).toContain("1 error(s)");
  });

  it("accepts the legacy `query` spelling as keywords", async () => {
    await createFilesSearchTool("agent-1").execute("call", { query: "legacy" });
    expect(querySearchIndex.mock.calls[0]![0].q).toBe("legacy");
  });
});
