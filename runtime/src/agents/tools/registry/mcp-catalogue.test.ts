import { afterEach, describe, expect, it } from "vitest";
import { recordPluginTool } from "./catalog.js";
import {
  __resetMcpToolCatalogueForTest,
  agentMcpToolEntries,
  findAgentMcpTool,
  listAgentMcpTools,
  type McpCatalogueServer,
  mcpToolSummary,
  recordAgentMcpServers,
} from "./mcp-catalogue.js";

function server(serverName: string, tools: string[], extra: Partial<McpCatalogueServer> = {}): McpCatalogueServer {
  return {
    serverName,
    ownerOnly: false,
    resident: false,
    tools: tools.map((name) => ({ name, description: `${name} does a ${serverName} thing.` })),
    ...extra,
  };
}

afterEach(() => {
  __resetMcpToolCatalogueForTest();
});

describe("an agent's MCP tool catalogue", () => {
  it("keeps what the agent's last run listed, per agent", () => {
    recordAgentMcpServers("main", [server("meme", ["publish", "draft_create"])]);
    recordAgentMcpServers("bay", [server("crm", ["lead_find"])]);
    expect(listAgentMcpTools("main").map((tool) => [tool.serverName, tool.name])).toEqual([
      ["meme", "publish"],
      ["meme", "draft_create"],
    ]);
    expect(findAgentMcpTool("bay", "lead_find")?.serverName).toBe("crm");
    expect(findAgentMcpTool("bay", "publish")).toBeUndefined();
  });

  it("drops a server the next run did not list, and keeps one the run deliberately skipped", () => {
    recordAgentMcpServers("main", [
      server("meme", ["publish"], { ownerOnly: true }),
      server("plain", ["lookup"]),
      server("gone", ["old_tool"]),
    ]);
    // A visitor's turn skips the signed server and lists only the plain one.
    recordAgentMcpServers("main", [server("plain", ["lookup"])], ["meme"]);
    expect(listAgentMcpTools("main").map((tool) => tool.name)).toEqual(["publish", "lookup"]);
    expect(findAgentMcpTool("main", "publish")?.ownerOnly).toBe(true);
    recordAgentMcpServers("main", []);
    expect(listAgentMcpTools("main")).toEqual([]);
  });

  it("offers neither a resident server's tools nor a name the static catalogue holds as loadable rows", () => {
    recordPluginTool({ name: "mcp_catalogue_taken", description: "A registered tool." });
    recordAgentMcpServers("main", [
      server("meme", ["publish", "mcp_catalogue_taken"]),
      server("always", ["always_on"], { resident: true }),
    ]);
    expect(agentMcpToolEntries("main").map((entry) => entry.name)).toEqual(["publish"]);
    expect(findAgentMcpTool("main", "always_on")?.resident).toBe(true);
  });
});

describe("the judge-facing summary of an MCP tool", () => {
  it("names the server first and folds the server's own account in briefly", () => {
    recordAgentMcpServers("main", [
      server("meme", ["publish"], { about: "Meme hosts small web apps called memes. Use it to draft and publish." }),
    ]);
    const [entry] = agentMcpToolEntries("main");
    expect(entry.summary).toBe(
      'MCP server "meme": publish does a meme thing. (server: Meme hosts small web apps called memes. Use it to draft and publish.)',
    );
    expect(entry.source).toBe("mcp");
    expect(entry.description).toBe("publish does a meme thing.");
  });

  it("stays within the candidate's text limit whatever the server sends", () => {
    const tool = {
      serverName: "meme",
      ownerOnly: false,
      resident: false,
      name: "publish",
      description: "word ".repeat(400),
      about: "about ".repeat(400),
    };
    const summary = mcpToolSummary(tool);
    expect(summary.startsWith('MCP server "meme": word')).toBe(true);
    expect(summary.length).toBeLessThanOrEqual(400);
  });
});
