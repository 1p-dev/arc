import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpScope } from "../../canon/api-key-scopes.js";
import type { ApiKeyCaller } from "../../gateway/api-key-caller.js";
import { createApiKey, hashApiKey, mintApiKeyId } from "../../gateway/api-keys-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { VERSION } from "../../version.js";
import { buildApiKeyCaller, toolsForScopes } from "../caller.js";
import { HARNESS_SKILL_LOCATIONS, readHarnessSkill } from "../harness-skill.js";
import { MCP_ANY_SCOPE, type McpConnection, type McpToolContext } from "../tool-definition.js";
import { MCP_TOOLS } from "./index.js";
import { MCP_SETUP_TOOL_NAME } from "./setup.js";

/**
 * `setup`: who the harness is, what its key lets it do, the instance, and the
 * Player One skill with where to save it. Open to every key; it calls nothing.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const SHIPPED_SKILL = path.resolve(here, "..", "..", "..", "assets", "docs", "mcp-harness", "SKILL.md");

const setupTool = () => {
  const tool = MCP_TOOLS.find((candidate) => candidate.name === MCP_SETUP_TOOL_NAME);
  if (!tool) {
    throw new Error("no setup tool");
  }
  return tool;
};

type SetupAnswer = {
  you: { name: string; contact: string | null; scopes: string[]; owner: boolean };
  can: string[];
  cannot: string[];
  tools: string[];
  instance: { url: string | null; mcpUrl: string | null; playerOneVersion: string };
  skill: { name: string; version: string; sha256: string; saveTo: unknown[]; otherwise: string; text: string };
};

function callerWith(scopes: McpScope[]): ApiKeyCaller {
  return {
    keyId: "ak_setup",
    contactId: "contact_setup",
    displayName: "Claude Code (laptop)",
    scopes,
    allowedMethods: new Set(toolsForScopes(MCP_TOOLS, scopes).flatMap((tool) => tool.methods)),
  };
}

const CONNECTION: McpConnection = {
  origin: "https://player-one.example.test",
  contactHandle: async () => "c-7kq2",
};

/** `null` runs the tool with no connection at all, as a unit test of a tool may. */
async function runSetup(caller: ApiKeyCaller, connection: McpConnection | null = CONNECTION) {
  const methodsCalled: string[] = [];
  const ctx: McpToolContext = {
    caller,
    ...(connection ? { connection } : {}),
    async call() {
      methodsCalled.push("called");
      throw new Error("setup calls no gateway method");
    },
  };
  const result = await setupTool().run(ctx, {});
  return { result, answer: result.structured as SetupAnswer, methodsCalled };
}

describe("setup is open to every key and calls nothing", () => {
  it("is scope any, with no methods and no arguments", () => {
    const tool = setupTool();
    expect(tool.scope).toBe(MCP_ANY_SCOPE);
    expect(tool.methods).toEqual([]);
    expect(Object.keys(tool.inputSchema)).toEqual([]);
  });

  it("is listed for every key, whatever its scopes, and widens no allowlist", () => {
    for (const scopes of [["mcp.read"], ["mcp.memory"], ["mcp.notify"], ["mcp.chat", "mcp.owner"]] as McpScope[][]) {
      expect(toolsForScopes(MCP_TOOLS, scopes).map((tool) => tool.name)).toContain(MCP_SETUP_TOOL_NAME);
      const withSetup = new Set(toolsForScopes(MCP_TOOLS, scopes).flatMap((tool) => tool.methods));
      const withoutSetup = new Set(
        toolsForScopes(
          MCP_TOOLS.filter((tool) => tool.name !== MCP_SETUP_TOOL_NAME),
          scopes,
        ).flatMap((tool) => tool.methods),
      );
      expect([...withSetup].toSorted()).toEqual([...withoutSetup].toSorted());
    }
  });
});

describe("what setup tells a harness", () => {
  it("says who the harness is and where it is connected", async () => {
    const { answer, result, methodsCalled } = await runSetup(callerWith(["mcp.read"]));
    expect(answer.you).toEqual({ name: "Claude Code (laptop)", contact: "c-7kq2", scopes: ["mcp.read"], owner: false });
    expect(answer.instance).toEqual({
      url: "https://player-one.example.test",
      mcpUrl: "https://player-one.example.test/mcp",
      playerOneVersion: VERSION,
    });
    expect(result.text).toContain('You are "Claude Code (laptop)", contact c-7kq2, on this Player One instance.');
    expect(result.text).toContain(
      `Instance: https://player-one.example.test (MCP at https://player-one.example.test/mcp), Player One ${VERSION}.`,
    );
    expect(methodsCalled).toEqual([]);
  });

  it("gives each scope set its own capabilities and tools, and nothing it was not given", async () => {
    const cases: Array<{ scopes: McpScope[]; can: RegExp[]; cannotMention: RegExp[] }> = [
      { scopes: ["mcp.read"], can: [/^Read Player One's agents/], cannotMention: [/^Start chats/, /^Search and read/] },
      {
        scopes: ["mcp.memory"],
        can: [/^Search and read what Player One knows/],
        cannotMention: [/^Read Player One's agents/],
      },
      {
        scopes: ["mcp.chat", "mcp.owner"],
        can: [/^Start chats/, /carry the operator's authority/],
        cannotMention: [/^Answer the decisions/],
      },
      { scopes: ["mcp.decide", "mcp.notify"], can: [/^Answer the decisions/, /^Send the operator/], cannotMention: [] },
      {
        scopes: ["mcp.chat", "mcp.model"],
        can: [/^Start chats/, /^Set the model of a chat you started/],
        cannotMention: [/^Answer the decisions/],
      },
    ];
    for (const { scopes, can, cannotMention } of cases) {
      const { answer, result } = await runSetup(callerWith(scopes));
      expect(answer.tools, scopes.join()).toEqual(toolsForScopes(MCP_TOOLS, scopes).map((tool) => tool.name));
      expect(answer.can.length, scopes.join()).toBe(can.length);
      for (const [index, pattern] of can.entries()) {
        expect(answer.can[index], scopes.join()).toMatch(pattern);
      }
      for (const pattern of cannotMention) {
        expect(
          answer.can.some((line) => pattern.test(line)),
          `${scopes.join()} can ${pattern}`,
        ).toBe(false);
        expect(
          answer.cannot.some((line) => pattern.test(line)),
          `${scopes.join()} is told it cannot ${pattern}`,
        ).toBe(true);
      }
      // A tool the key does not have is never offered in its list.
      const others = MCP_TOOLS.filter((tool) => !answer.tools.includes(tool.name)).map((tool) => tool.name);
      expect(result.text.split("----- SKILL.md -----")[0]).not.toMatch(
        new RegExp(`Your tools:[^\\n]*\\b(${others.join("|") || "$^"})\\b`),
      );
    }
  });

  it("says plainly when chat messages do not carry the operator's authority", async () => {
    const { answer } = await runSetup(callerWith(["mcp.chat"]));
    expect(answer.you.owner).toBe(false);
    expect(answer.cannot).toContain(
      "Your chat messages never carry the operator's authority, so agents keep owner-only tools out of your reach.",
    );
    const readOnly = await runSetup(callerWith(["mcp.read"]));
    // Without Chat there are no chat messages to speak of.
    expect([...readOnly.answer.can, ...readOnly.answer.cannot].join("\n")).not.toMatch(/authority/);
  });

  it("hands over the shipped skill byte for byte, with its version, content check and where to save it", async () => {
    const shipped = fs.readFileSync(SHIPPED_SKILL, "utf8");
    const { answer, result } = await runSetup(callerWith(["mcp.read"]));
    expect(answer.skill.text).toBe(shipped);
    expect(result.text.endsWith(`----- SKILL.md -----\n${shipped}`)).toBe(true);
    expect(answer.skill.version).toBe(readHarnessSkill().version);
    expect(answer.skill.sha256).toBe(readHarnessSkill().sha256);
    expect(answer.skill.saveTo).toEqual(HARNESS_SKILL_LOCATIONS);
    expect(result.text).toContain(
      "Claude Code: ~/.claude/skills/player-one/SKILL.md (every project) or .claude/skills/player-one/SKILL.md",
    );
  });

  it("still answers without the route's facts, naming no address and no handle", async () => {
    const { answer, result } = await runSetup(callerWith(["mcp.read"]), null);
    expect(answer.instance.url).toBeNull();
    expect(answer.you.contact).toBeNull();
    expect(result.text).toContain('You are "Claude Code (laptop)" on this Player One instance.');
  });
});

describe("setup never carries a secret", () => {
  let directory = "";

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "mcp-setup-"));
    setPlayerOneDbPathForTests(join(directory, "1p.db"));
  });

  afterEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  it("names neither the key nor its hash, whatever the key may do", async () => {
    for (const scopes of [
      ["mcp.read"],
      ["mcp.chat", "mcp.owner"],
      ["mcp.memory", "mcp.decide", "mcp.notify"],
    ] as McpScope[][]) {
      const { record, token } = createApiKey({
        id: mintApiKeyId(),
        name: "Claude Code (laptop)",
        scopes,
        contactId: "contact_secret",
      });
      const caller = buildApiKeyCaller(record, MCP_TOOLS);
      expect(caller).not.toBeNull();
      const { result } = await runSetup(caller as ApiKeyCaller);
      const everything = JSON.stringify(result);
      expect(everything).not.toContain(token);
      expect(everything).not.toContain(hashApiKey(token));
      // Not even the part after the prefix a list shows.
      expect(everything).not.toContain(token.slice(record.keyPrefix.length));
      expect(everything).not.toMatch(/ek_[A-Za-z0-9_-]{8,}/);
    }
  });
});
