/**
 * The MCP registry's reading half (`mcp-selection.ts`): what kind each entry
 * is, and what a selection of names resolves to. The hostile cases are the
 * places a `vault:{id}` reference must never be, because a filled value there
 * reaches a command line, a process list or a log.
 */

import { describe, expect, it } from "vitest";
import { mcpServerKind, mcpServerSecretPlacementRefusal, resolveMcpServerSelection } from "./mcp-selection.js";

const REF = "vault:{11111111-2222-4333-8444-555555555555}";

const servers = {
  github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: REF } },
  linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: `Bearer ${REF}` } },
  plain: { url: "https://example.com/mcp" },
  both: { command: "x", url: "https://example.com/mcp" },
  neither: { resident: true },
};

describe("an MCP registry entry's kind", () => {
  it("is local for a command and remote for a url", () => {
    expect(mcpServerKind(servers.github)).toBe("local");
    expect(mcpServerKind(servers.linear)).toBe("remote");
  });

  it("is none for an entry with both or neither, or an empty one", () => {
    expect(mcpServerKind(servers.both)).toBeUndefined();
    expect(mcpServerKind(servers.neither)).toBeUndefined();
    expect(mcpServerKind({ command: "  " })).toBeUndefined();
  });
});

describe("where a Vault reference may be", () => {
  it("is a local server's env value, or a remote server's header value", () => {
    expect(mcpServerSecretPlacementRefusal("github", servers.github)).toBeUndefined();
    expect(mcpServerSecretPlacementRefusal("linear", servers.linear)).toBeUndefined();
  });

  it.each([
    ["in argv", { command: "npx", args: ["--token", REF] }],
    ["as the command", { command: REF }],
    ["in a url", { url: `https://example.com/mcp?key=${REF}` }],
    ["in a url's credentials", { url: `https://user:${REF}@example.com/mcp` }],
    ["in cwd", { command: "node", cwd: `/tmp/${REF}` }],
    ["in a remote server's env, which nothing hands to it", { url: "https://example.com/mcp", env: { TOKEN: REF } }],
    ["in a local server's headers", { command: "node", headers: { Authorization: REF } }],
    ["as an env variable's name", { command: "node", env: { [REF]: "1" } }],
    ["in a bare form, vault:<id>", { command: "npx", args: ["vault:11111111-2222-4333-8444-555555555555"] }],
    ["deep inside another field", { command: "node", extra: { nested: [{ token: REF }] } }],
  ])("is never %s", (_where, server) => {
    expect(mcpServerSecretPlacementRefusal("s", server)).toBeDefined();
  });

  it("is never in a server's name", () => {
    expect(mcpServerSecretPlacementRefusal(REF, { command: "node" })).toBeDefined();
  });
});

describe("a selection of servers", () => {
  it("resolves to the entries named, in order, each once, with their kind", () => {
    const selection = resolveMcpServerSelection(servers, ["linear", "github", "linear"]);
    expect(selection).toEqual({
      ok: true,
      servers: [
        { name: "linear", kind: "remote", server: servers.linear },
        { name: "github", kind: "local", server: servers.github },
      ],
    });
  });

  it("is refused whole for a name not in the registry", () => {
    const selection = resolveMcpServerSelection(servers, ["github", "nope", "", 7]);
    expect(selection).toMatchObject({ ok: false, unknown: ["nope", ""] });
  });

  it("is refused whole for an entry that is no server, or holds a reference in the wrong place", () => {
    const leaky = { ...servers, leaky: { command: "npx", args: [REF] } };
    const selection = resolveMcpServerSelection(leaky, ["github", "both", "leaky"]);
    expect(selection).toMatchObject({ ok: false, refused: ["both", "leaky"] });
    expect(selection.ok ? "" : selection.error).toContain("command line or a log");
  });

  it("is refused for a name that is an object's own key only, not one it inherits", () => {
    expect(resolveMcpServerSelection(servers, ["toString", "__proto__"])).toMatchObject({ ok: false });
  });

  it("is bounded", () => {
    const names = Array.from({ length: 40 }, (_, n) => `s${n}`);
    expect(resolveMcpServerSelection({}, names)).toMatchObject({ ok: false });
  });
});
