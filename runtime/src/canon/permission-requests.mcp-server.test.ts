import { describe, expect, it } from "vitest";
import {
  PERMISSION_REQUEST_KINDS,
  PERMISSION_TOOL_REQUEST_KINDS,
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindFitsTarget,
  permissionRequestKindIsInstanceWide,
  permissionRequestKindIsSelfOnly,
} from "./permission-requests.js";

/**
 * The mcp-server card (harness agents plan, decision 13): a harness agent's own MCP server that holds a Vault key goes
 * into its own list only on the operator's yes, on a card that says where the server is, which variables the keys fill,
 * and that saying yes grants no key. A server with no key needs no card, and the card is for the asking agent alone.
 */

const ITEM = "11111111-2222-4333-8444-555555555555";
const REF = `vault:{${ITEM}}`;
const ADD = {
  kind: "mcp-server",
  name: "gh",
  serverKind: "local",
  server: { command: "npx", args: ["-y", "gh-mcp"], env: { GH_API: REF, LOG_LEVEL: "info" } },
};

describe("the mcp-server card", () => {
  it("is an agent's card for itself, never the instance's and never one the general tool raises", () => {
    expect(PERMISSION_REQUEST_KINDS).toContain("mcp-server");
    expect(permissionRequestKindIsInstanceWide("mcp-server")).toBe(false);
    expect(permissionRequestKindIsSelfOnly("mcp-server")).toBe(true);
    expect(PERMISSION_TOOL_REQUEST_KINDS as readonly string[]).not.toContain("mcp-server");
    expect(permissionRequestKindFitsTarget("mcp-server", false)).toBe(true);
    expect(permissionRequestKindFitsTarget("mcp-server", true)).toBe(false);
  });

  it("asks to add the server for the agent only, naming the variable the key fills and that the Vault still decides", () => {
    const parsed = normalizePermissionRequestChange(ADD);
    if (!parsed.ok) {
      throw new Error(parsed.reason);
    }
    expect(parsed.change).toMatchObject({ kind: "mcp-server", name: "gh", serverKind: "local", vaultItems: [ITEM] });
    expect(describePermissionRequest({ requester: "Robin", target: "Robin", self: true }, parsed.change)).toBe(
      `Robin asks to add the local MCP server gh, started as \`npx -y gh-mcp\`, to its own servers only, with GH_API filled from the Vault key ${ITEM} at the start of each of its sessions, while the Vault grants that key to it`,
    );
    expect(
      describePermissionRequestOutcome({ requester: "Robin", target: "Robin", self: true }, parsed.change, "approved"),
    ).toContain("only while the key is granted to you");
    expect(
      describePermissionRequestOutcome({ requester: "Robin", target: "Robin", self: true }, parsed.change, "denied"),
    ).toContain("Nothing changed");
  });

  it("names a remote server by its address and the header the key fills", () => {
    const parsed = normalizePermissionRequestChange({
      kind: "mcp-server",
      name: "linear",
      serverKind: "remote",
      server: { url: "https://mcp.example.com/mcp", headers: { Authorization: `Bearer ${REF}` } },
    });
    if (!parsed.ok) {
      throw new Error(parsed.reason);
    }
    expect(describePermissionRequest({ requester: "Robin", target: "Robin", self: true }, parsed.change)).toContain(
      "the remote MCP server linear at https://mcp.example.com/mcp to its own servers only, with Authorization filled",
    );
  });

  it.each([
    ["a server that holds no key, which needs no card", { server: { command: "npx", args: ["gh-mcp"] } }],
    [
      "a stray vault:{ that the session would not fill, which needs no card",
      { server: { command: "npx", args: ["gh-mcp"], env: { GH_API: `vault:{${ITEM}` } } },
    ],
    ["a key in an argument, where the card would not show it as one", { server: { command: "npx", args: [REF] } }],
    ["a key in a variable's name", { server: { command: "npx", args: ["x"], env: { [REF]: "x" } } }],
    ["a kind that is not the server's", { serverKind: "remote" }],
    ["a server that is both kinds", { server: { command: "npx", url: "https://x.example", env: { A: REF } } }],
    ["a name that is a path", { name: "../gh" }],
    ["a name over two lines", { name: "gh\nApprove" }],
    ["an entry over 16 KiB", { server: { command: "npx", args: ["x".repeat(17 * 1024)], env: { A: REF } } }],
    ["a server that is no object", { server: "npx gh-mcp" }],
  ])("refuses %s", (_label, override) => {
    expect(normalizePermissionRequestChange({ ...ADD, ...override })).toMatchObject({ ok: false });
  });
});
