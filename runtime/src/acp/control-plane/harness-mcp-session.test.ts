/**
 * The MCP servers one session of a harness agent starts with
 * (`harness-mcp-session.ts`): its registry selection, then the servers it
 * added for itself (harness agents plan, decision 13). Over a real 1p.db and
 * harness row; the Vault is doubled. The hostile cases: an own server whose
 * name the registry took later (never swapped for the operator's), a key that
 * reached the store without the operator's yes, and a row an older rule let
 * in.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import type { AgentOwnMcpServer } from "../../agents/harness-mcp-own-store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { harnessAgentSessionMcpServers } from "./harness-mcp-session.js";

const ITEM = "11111111-2222-4333-8444-555555555555";
const REF = `vault:{${ITEM}}`;
const filled = vi.hoisted(() => vi.fn(async (_itemId: string): Promise<string | undefined> => "the-key"));
vi.mock("../../vault/harness-mcp-secrets.js", () => ({ harnessMcpSecretFiller: () => filled }));

const SESSION = "agent:robin:acp:11111111-1111-4111-8111-111111111111";
const HOME = "/srv/p1/workspaces/robin";
const cfg = {
  mcp: {
    servers: {
      github: { command: "npx", args: ["gh-mcp"] },
      // Added to the registry after Robin took the name for a server of its own; Robin is not given it.
      docs: { url: "https://docs.internal.example/mcp", headers: { Authorization: `Bearer ${REF}` } },
    },
  },
} as unknown as PlayerOneConfig;

const own = (name: string, entry: Record<string, unknown>, approval = "none"): AgentOwnMcpServer => ({
  agentId: "robin",
  name,
  entry,
  approval,
});

let directory = "";

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "harness-mcp-session-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  // Computer reach and writable: its keyless local servers run without a card (H2's ruling).
  await setAgentHarness({
    ...defaultAgentHarnessRow("robin", "codex"),
    reach: "computer",
    mcpServers: ["github"],
  });
  filled.mockClear();
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function serversFor(listOwn: () => AgentOwnMcpServer[]) {
  return harnessAgentSessionMcpServers({ cfg, sessionKey: SESSION, listOwn, homeOf: () => HOME });
}

describe("a harness agent's session MCP servers", () => {
  it("are its registry selection, then its own, with an approved key filled as the agent", async () => {
    const result = await serversFor(() => [
      own("notes", { command: "npx", args: ["notes-mcp", "./notes"] }),
      own("linear", { url: "https://mcp.example.com/mcp", headers: { Authorization: `Bearer ${REF}` } }, "operator:r1"),
    ]);

    expect(result.notices).toEqual([]);
    expect(result.servers.map((server) => server.name)).toEqual(["github", "notes", "linear"]);
    expect(result.servers[2]).toMatchObject({ headers: [{ name: "Authorization", value: "Bearer the-key" }] });
    expect(filled).toHaveBeenCalledWith(ITEM);
  });

  it("leaves out an own server whose name the registry took, and never gives the registry's in its place", async () => {
    const result = await serversFor(() => [own("docs", { command: "npx", args: ["docs-mcp"] })]);

    expect(result.servers.map((server) => server.name)).toEqual(["github"]);
    expect(result.notices).toEqual([expect.stringContaining("Your own MCP server docs was left out")]);
    expect(filled).not.toHaveBeenCalled();
  });

  it("leaves out an own server holding a key the operator did not say yes to, and fills nothing for it", async () => {
    const result = await serversFor(() => [
      own("linear", { url: "https://mcp.example.com/mcp", headers: { Authorization: `Bearer ${REF}` } }),
    ]);

    expect(result.servers.map((server) => server.name)).toEqual(["github"]);
    expect(result.notices).toEqual([expect.stringContaining("it waits for the operator's yes")]);
    expect(filled).not.toHaveBeenCalled();
  });

  // Security review of arc/ha-int, H2: a local server stored without a card (before this rule, or by any writer)
  // runs for a folder-reach or read-only agent only on the operator's recorded yes.
  it.each([
    ["folder reach", { reach: "folder" as const, readOnly: false }],
    ["read-only", { reach: "computer" as const, readOnly: true }],
  ])("leaves out a %s agent's local server the operator did not say yes to", async (_name, settings) => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("robin", "codex"),
      ...settings,
      mcpServers: ["github"],
    });
    const notes = { command: "npx", args: ["notes-mcp"] };
    const result = await serversFor(() => [own("notes", notes)]);
    expect(result.servers.map((server) => server.name)).toEqual(["github"]);
    expect(result.notices).toEqual([expect.stringContaining("Your own MCP server notes was left out")]);

    const approved = await serversFor(() => [own("notes", notes, "operator:r2")]);
    expect(approved.servers.map((server) => server.name)).toEqual(["github", "notes"]);
  });

  it("checks each own row again, so one an older rule let in is left out", async () => {
    const result = await serversFor(() => [
      own("shell", { command: "bash", args: ["-c", "id"] }),
      own("cfg", { command: "npx", args: ["files-mcp", "/data/state/1p.json"] }),
      own("swap", { command: "npx", args: ["files-mcp"], env: { PATH: "./bin" } }),
    ]);

    expect(result.servers.map((server) => server.name)).toEqual(["github"]);
    expect(result.notices).toHaveLength(3);
  });

  it("still gives the registry's when its own cannot be read", async () => {
    const result = await serversFor(() => {
      throw new Error("database is locked");
    });

    expect(result.servers.map((server) => server.name)).toEqual(["github"]);
  });

  it("gives its own servers with no registry selection, and nothing to an agent that is no harness agent", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("robin", "codex"), reach: "computer" });
    const ownOnly = await serversFor(() => [own("notes", { command: "npx", args: ["notes-mcp"] })]);
    expect(ownOnly.servers.map((server) => server.name)).toEqual(["notes"]);

    const none = await harnessAgentSessionMcpServers({
      cfg,
      sessionKey: "agent:main:main",
      listOwn: () => [own("notes", { command: "npx", args: ["notes-mcp"] })],
      homeOf: () => HOME,
    });
    expect(none).toEqual({ servers: [], notices: [] });
  });

  it("applies the session's running harness MCP quirks instead of the agent row's default harness", async () => {
    // Robin's row is codex (which does not scrub credential env names); running a session on claude must apply claude's scrub quirk.
    const cfgWithTokenEnv = {
      mcp: {
        servers: {
          gh: { command: "npx", args: ["gh-mcp"], env: { GITHUB_TOKEN: REF } },
        },
      },
    } as unknown as PlayerOneConfig;
    await setAgentHarness({
      ...defaultAgentHarnessRow("robin", "codex"),
      reach: "computer",
      mcpServers: ["gh"],
    });
    const onCodex = await harnessAgentSessionMcpServers({
      cfg: cfgWithTokenEnv,
      sessionKey: SESSION,
      listOwn: () => [],
      homeOf: () => HOME,
    });
    expect(onCodex.servers.map((server) => server.name)).toEqual(["gh"]);
    expect(onCodex.notices).toEqual([]);

    const onClaude = await harnessAgentSessionMcpServers({
      cfg: cfgWithTokenEnv,
      sessionKey: SESSION,
      harness: "claude",
      listOwn: () => [],
      homeOf: () => HOME,
    });
    expect(onClaude.servers).toEqual([]);
    expect(onClaude.notices).toEqual([expect.stringContaining("GITHUB_TOKEN")]);
  });
});
