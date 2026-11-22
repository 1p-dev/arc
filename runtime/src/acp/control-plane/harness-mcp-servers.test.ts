/**
 * A harness agent's own MCP servers in `session/new` form
 * (`harness-mcp-servers.ts`). The hostile cases: a `vault:{id}` that must
 * never reach argv or a log, a reference that will not fill, a variable its
 * harness would blank, a server no harness can take, and a name the registry
 * does not hold. The scrub rule is Claude Code's own and is pinned here.
 */

import { describe, expect, it, vi } from "vitest";
import { buildHarnessSessionMcpServers, claudeCodeScrubsEnvName } from "./harness-mcp-servers.js";

const ITEM = "11111111-2222-4333-8444-555555555555";
const REF = `vault:{${ITEM}}`;
const SECRET = "ghp_stand_in_value_0123456789"; // secret-scan-ok: a stand-in, never a real key

const registry = {
  github: {
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    env: { GH_API: REF, LOG_LEVEL: "info" },
  },
  linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: `Bearer ${REF}` } },
  plain: { url: "https://example.com/mcp" },
  scrubbed: { command: "node", args: ["server.js"], env: { GITHUB_TOKEN: REF } },
  folder: { command: "node", args: ["server.js"], cwd: "/srv/mcp" },
  signed: { url: "https://peer.example.com/mcp", auth: "instance-signature", destination: "peer" },
  leaky: { command: "npx", args: ["--token", REF] },
};

const granted = async (itemId: string) => (itemId === ITEM ? SECRET : undefined);

describe("a harness agent's own MCP servers for one session", () => {
  it("are the registry's entries it names, local and remote, with their values filled", async () => {
    const result = await buildHarnessSessionMcpServers({
      registry,
      names: ["github", "linear", "plain"],
      quirks: [],
      fillRef: granted,
    });
    expect(result.notices).toEqual([]);
    expect(result.servers).toEqual([
      {
        name: "github",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: [
          { name: "GH_API", value: SECRET },
          { name: "LOG_LEVEL", value: "info" },
        ],
      },
      {
        type: "http",
        name: "linear",
        url: "https://mcp.linear.app/mcp",
        headers: [{ name: "Authorization", value: `Bearer ${SECRET}` }],
      },
      { type: "http", name: "plain", url: "https://example.com/mcp", headers: [] },
    ]);
  });

  it("never puts a secret in argv: a reference there leaves the server out and asks the Vault nothing", async () => {
    const fillRef = vi.fn(granted);
    const result = await buildHarnessSessionMcpServers({ registry, names: ["leaky"], quirks: [], fillRef });
    expect(result.servers).toEqual([]);
    expect(result.notices[0]).toContain("command line or a log");
    expect(fillRef).not.toHaveBeenCalled();
  });

  it("never sends the literal reference: one that will not fill leaves its server out", async () => {
    const result = await buildHarnessSessionMcpServers({
      registry,
      names: ["github", "linear"],
      quirks: [],
      fillRef: async () => undefined,
    });
    expect(result.servers).toEqual([]);
    expect(result.notices).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain("vault:");
  });

  it("names a server and why in a notice, never a value", async () => {
    const result = await buildHarnessSessionMcpServers({
      registry,
      names: ["scrubbed"],
      quirks: ["scrubs-credential-env-names"],
      fillRef: granted,
    });
    expect(result.notices).toEqual([
      "The MCP server scrubbed was left out: its harness blanks GITHUB_TOKEN, so it would start without it.",
    ]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("gives a harness that does not blank variables the same server", async () => {
    const result = await buildHarnessSessionMcpServers({
      registry,
      names: ["scrubbed"],
      quirks: [],
      fillRef: granted,
    });
    expect(result.servers).toHaveLength(1);
  });

  it("sends a remote server's secret as a header value, which a blanking harness passes", async () => {
    const result = await buildHarnessSessionMcpServers({
      registry,
      names: ["linear"],
      quirks: ["scrubs-credential-env-names"],
      fillRef: granted,
    });
    expect(result.servers).toHaveLength(1);
  });

  it.each([
    ["needs a working folder", "folder", "working folder"],
    ["signs with this instance's identity", "signed", "instance's identity"],
    ["is not in the registry", "nope", "Not in the MCP registry"],
    ["is an inherited name, not an entry", "__proto__", "Not in the MCP registry"],
  ])("leaves out a server that %s, and keeps the rest", async (_why, name, notice) => {
    const result = await buildHarnessSessionMcpServers({
      registry,
      names: [name, "plain"],
      quirks: [],
      fillRef: granted,
    });
    expect(result.servers.map((server) => server.name)).toEqual(["plain"]);
    expect(result.notices[0]).toContain(notice);
  });

  it("leaves a local server out, unfilled, for a harness that takes local servers only on its command line", async () => {
    // GitHub Copilot CLI 1.0.114 refuses a stdio server in `session/new`; its command line is no place for a value.
    const fillRef = vi.fn(granted);
    const result = await buildHarnessSessionMcpServers({
      registry,
      names: ["github", "linear"],
      quirks: ["refuses-session-stdio-servers"],
      fillRef,
    });
    expect(result.servers.map((server) => server.name)).toEqual(["linear"]);
    expect(result.notices).toEqual([expect.stringMatching(/^The MCP server github was left out: .*command line/u)]);
    expect(JSON.stringify(result.notices)).not.toContain(SECRET);
    // Only the remote server's header asked the Vault.
    expect(fillRef).toHaveBeenCalledTimes(1);
  });

  it("takes each name once, in the order the profile names them", async () => {
    const result = await buildHarnessSessionMcpServers({
      registry,
      names: ["plain", "linear", "plain"],
      quirks: [],
      fillRef: granted,
    });
    expect(result.servers.map((server) => server.name)).toEqual(["plain", "linear"]);
  });
});

describe("Claude Code's env scrub, as the translation allows for it", () => {
  it.each([
    "P1_SEAT_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "seatPat",
    "P1_SEAT_CREDS",
    "MY_PASS",
    "x_cookie",
    "dbCredentials",
    "GITHUB_TOKEN",
    "OPENAI_APIKEY",
    "SENTRY_DSN",
  ])("blanks %s", (name) => {
    expect(claudeCodeScrubsEnvName(name)).toBe(true);
  });

  it.each(["P1_SEAT_MCP", "PASSPORT_ID", "PATH", "AUTHOR", "LOG_LEVEL", "GH_API"])("leaves %s alone", (name) => {
    expect(claudeCodeScrubsEnvName(name)).toBe(false);
  });
});
