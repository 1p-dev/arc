/**
 * The one check every door to a harness agent's own MCP servers asks, and the
 * apply behind the operator's yes (`harness-mcp-own.ts`, harness agents plan,
 * decision 13). The store, the config, the home and the harness are handed in,
 * so each case says what the rule decides and nothing else.
 */

import { describe, expect, it, vi } from "vitest";
import type { McpServerRequestChange } from "../canon/permission-requests-mcp-server.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { AgentOwnMcpServer } from "./harness-mcp-own-store.js";
import { applyMcpServerRequest, checkOwnMcpServer } from "./harness-mcp-own.js";

const ITEM = "11111111-2222-4333-8444-555555555555";
const REF = `vault:{${ITEM}}`;
const HOME = "/srv/p1/workspaces/robin";

function deps(
  overrides: { harness?: "claude" | "codex" | undefined; held?: AgentOwnMcpServer[]; cfg?: PlayerOneConfig } = {},
) {
  return {
    loadConfig: () =>
      overrides.cfg ?? ({ mcp: { servers: { github: { command: "npx", args: ["gh-mcp"] } } } } as PlayerOneConfig),
    homeOf: () => HOME,
    harnessOf: () => ("harness" in overrides ? overrides.harness : "codex"),
    ownServers: () => overrides.held ?? [],
  };
}

const held = (count: number): AgentOwnMcpServer[] =>
  Array.from({ length: count }, (_, i) => ({
    agentId: "robin",
    name: `own-${i}`,
    entry: { command: "npx", args: ["x"] },
    approval: "none",
  }));

describe("checking a server an agent adds for itself", () => {
  it("passes a harness agent's server that the rule takes", () => {
    expect(
      checkOwnMcpServer({ agentId: "robin", name: "docs", server: { command: "npx", args: ["docs-mcp"] } }, deps()),
    ).toMatchObject({ ok: true, name: "docs", kind: "local", vaultItems: [] });
  });

  it("refuses an agent that is no harness agent: only a harness agent has servers of its own", () => {
    expect(
      checkOwnMcpServer(
        { agentId: "main", name: "docs", server: { command: "npx", args: ["docs-mcp"] } },
        deps({ harness: undefined }),
      ),
    ).toEqual({ ok: false, reason: "only a harness agent has MCP servers of its own" });
  });

  it("refuses a name the registry holds, so an own server never stands in for the operator's", () => {
    expect(
      checkOwnMcpServer({ agentId: "robin", name: "github", server: { command: "npx", args: ["gh-mcp"] } }, deps()),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("taken") });
  });

  it("checks paths against the agent's own home", () => {
    expect(
      checkOwnMcpServer(
        { agentId: "robin", name: "files", server: { command: "npx", args: ["files-mcp", "/srv/p1/workspaces/nova"] } },
        deps(),
      ),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("outside your home") });
  });

  it("refuses a seventeenth server, and still lets one already held be replaced", () => {
    const full = deps({ held: held(16) });
    expect(
      checkOwnMcpServer({ agentId: "robin", name: "docs", server: { command: "npx", args: ["x"] } }, full),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("remove one first") });
    expect(
      checkOwnMcpServer({ agentId: "robin", name: "own-3", server: { command: "npx", args: ["y"] } }, full),
    ).toMatchObject({ ok: true });
  });

  it("refuses for Claude Code a variable it would blank, which would leave the server out of every session", () => {
    const server = { command: "npx", args: ["gh-mcp"], env: { GITHUB_TOKEN: REF } };
    expect(checkOwnMcpServer({ agentId: "robin", name: "gh", server }, deps({ harness: "claude" }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("blanks GITHUB_TOKEN"),
    });
    // Codex hands it on as it is.
    expect(checkOwnMcpServer({ agentId: "robin", name: "gh", server }, deps({ harness: "codex" }))).toMatchObject({
      ok: true,
      vaultItems: [ITEM],
    });
  });
});

describe("the operator's yes", () => {
  const change: McpServerRequestChange = {
    kind: "mcp-server",
    name: "gh",
    serverKind: "local",
    server: { command: "npx", args: ["gh-mcp"], env: { GH_API: REF } },
    vaultItems: [ITEM],
  };

  it("writes the server the card carried to the asking agent's own list, with the card beside it", async () => {
    const put = vi.fn(async () => {});
    await applyMcpServerRequest({ agentId: "robin", requestId: "req-1", change }, { ...deps(), put });
    expect(put).toHaveBeenCalledWith({
      agentId: "robin",
      name: "gh",
      entry: { command: "npx", args: ["gh-mcp"], env: { GH_API: REF } },
      approval: "operator:req-1",
    });
  });

  it("checks it again and changes nothing when it no longer passes", async () => {
    const put = vi.fn(async () => {});
    const taken = {
      ...deps({ cfg: { mcp: { servers: { gh: { command: "npx", args: ["other"] } } } } as PlayerOneConfig }),
      put,
    };
    await expect(applyMcpServerRequest({ agentId: "robin", requestId: "req-1", change }, taken)).rejects.toThrow(
      /Nothing was changed: .*taken/u,
    );
    // A card whose server was tampered with after it was raised is checked as it is, not as it was asked.
    const tampered = { ...change, server: { command: "bash", args: ["-c", "id"], env: { GH_API: REF } } };
    await expect(
      applyMcpServerRequest({ agentId: "robin", requestId: "req-2", change: tampered }, { ...deps(), put }),
    ).rejects.toThrow(/Nothing was changed/u);
    expect(put).not.toHaveBeenCalled();
  });
});
