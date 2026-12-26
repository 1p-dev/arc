/**
 * `skills_load` attaches the tools its skills declare
 * (`metadata.player-one.tools`), as the hydrated search does for a skill it
 * inlines. Seen on mai 2026-11-08: an agent loaded website-builder, which
 * declares panels and the workspace writers, then had to find and load those
 * tools itself.
 *
 * Real catalog and walk, temp home; the attach is a stub standing in for the
 * search's gated attach (`search/hydrate/attach.runtime.ts`).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetSkillCatalogForTest } from "../catalog/wiring.js";
import { clearWorkspaceSkillScanCache, resetSearchIndexForTest } from "../sync.js";
import { createSkillsLoadTool, type DeclaredToolsAttach, withDeclaredTools } from "./load.js";

let home: string;
let workspace: string;
const saved: Record<string, string | undefined> = {};

function place(name: string, tools?: string[]) {
  const dir = join(workspace, "skills", name);
  mkdirSync(dir, { recursive: true });
  const metadata = tools ? `metadata:\n  {"player-one": {"tools": ${JSON.stringify(tools)}}}\n` : "";
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: The ${name} skill\n${metadata}---\n\n# ${name} body\n`,
    "utf8",
  );
}

type Call = { ctx: { agentId: string; sessionKey: string; senderIsOwner?: boolean }; names: readonly string[] };

function tool(
  calls: Call[],
  outcome: (names: readonly string[]) => DeclaredToolsAttach,
  opts: { sandbox?: boolean; senderIsOwner?: boolean } = {},
  sessionKey: string | null = "agent:main:aa:chat-1",
) {
  return createSkillsLoadTool(
    {
      resolveEffectiveHintedSkills: async () => new Set<string>(),
      attachDeclaredTools: async (ctx, names) => {
        calls.push({ ctx, names });
        return outcome(names);
      },
      readSkillNoteSources: async () => ({ project: null, user: null, shared: null }),
      limitSkillNoteForLoad: (content) => ({
        content,
        truncated: false,
        sourceBytes: content.length,
        loadedBytes: content.length,
        omittedBytes: 0,
        limitBytes: 4096,
      }),
      bundledRoots: () => [],
    },
    workspace,
    "main",
    sessionKey ?? undefined,
    opts,
  );
}

const allLive = (names: readonly string[]): DeclaredToolsAttach => ({
  attached: names.map((name) => ({ name, description: `${name} does things.` })),
  refused: [],
  alreadyPresent: [],
});

type Marked = { content: Array<{ text: string }>; details: { alreadyPresent?: string[] }; addedToolNames?: string[] };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skills-load-tools-"));
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  delete process.env.PLAYER_ONE_WORKSPACE_DIR;
  workspace = join(home, ".1p", "workspaces", "main");
  mkdirSync(join(workspace, "skills"), { recursive: true });
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
});

afterEach(() => {
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(home, { recursive: true, force: true });
});

describe("skills_load attaches the tools its skills declare", () => {
  it("attaches one skill's tools, says so first, and carries the live-attach marker", async () => {
    place("site-maker", ["panels", "workspace_write_file"]);
    const calls: Call[] = [];
    const out = (await tool(calls, allLive, { senderIsOwner: true }).execute("call", {
      skill: "site-maker",
    })) as Marked;
    expect(calls).toEqual([
      {
        ctx: { agentId: "main", sessionKey: "agent:main:aa:chat-1", senderIsOwner: true },
        names: ["panels", "workspace_write_file"],
      },
    ]);
    expect(out.addedToolNames).toEqual(["panels", "workspace_write_file"]);
    const text = out.content[0].text;
    expect(text.startsWith("## Tools these skills use, attached (live now")).toBe(true);
    expect(text).toContain("- panels: panels does things.");
    expect(text).toContain("# site-maker body");
  });

  it("attaches the union across a multi-skill load, once each", async () => {
    place("a-skill", ["panels", "exec"]);
    place("b-skill", ["exec", "hosting"]);
    place("plain");
    const calls: Call[] = [];
    const out = (await tool(calls, allLive).execute("call", { skills: ["a-skill", "b-skill", "plain"] })) as Marked;
    expect(calls.map((c) => c.names)).toEqual([["panels", "exec", "hosting"]]);
    expect(out.addedToolNames).toEqual(["panels", "exec", "hosting"]);
    expect(out.content[0].text).toContain("# plain body");
  });

  it("names the tools the session had as already present, and refusals with their reason", async () => {
    place("site-maker", ["panels", "hosting", "secret_tool"]);
    const outcome = (): DeclaredToolsAttach => ({
      attached: [
        { name: "panels", description: "" },
        { name: "hosting", description: "Publish." },
      ],
      refused: [{ name: "secret_tool", reason: "owner-only." }],
      alreadyPresent: ["panels"],
    });
    const out = (await tool([], outcome).execute("call", { skill: "site-maker" })) as Marked;
    expect(out.addedToolNames).toEqual(["hosting"]);
    expect(out.details.alreadyPresent).toEqual(["panels"]);
    expect(out.content[0].text).toContain("- secret_tool: not attached, owner-only.");
  });

  it("attaches nothing for a preview, a jailed load, a skill with no tools, or no session", async () => {
    place("site-maker", ["panels"]);
    place("plain");
    const calls: Call[] = [];
    expect(typeof (await tool(calls, allLive).execute("call", { skill: "site-maker", preview: true }))).toBe("string");
    expect(typeof (await tool(calls, allLive).execute("call", { skill: "plain" }))).toBe("string");
    expect(typeof (await tool(calls, allLive, { sandbox: true }).execute("call", { skill: "site-maker" }))).toBe(
      "string",
    );
    expect(typeof (await tool(calls, allLive, {}, null).execute("call", { skill: "site-maker" }))).toBe("string");
    expect(calls).toEqual([]);
  });

  it("leaves the load as it was when the attach throws", async () => {
    place("site-maker", ["panels"]);
    const out = await tool([], () => {
      throw new Error("store gone");
    }).execute("call", { skill: "site-maker" });
    expect(typeof out).toBe("string");
    expect(out as string).toContain("# site-maker body");
  });
});

describe("withDeclaredTools", () => {
  it("is the text unchanged when nothing attached or was refused", () => {
    expect(withDeclaredTools("body", { attached: [], refused: [], alreadyPresent: [] })).toBe("body");
  });
});

describe("skills_load records what it puts in the chat", () => {
  function recording(recorded: Array<{ ctx: unknown; names: string[] }>, sessionKey = "agent:main:aa:chat-1") {
    return createSkillsLoadTool(
      {
        resolveEffectiveHintedSkills: async () => new Set<string>(),
        recordLoaded: async (ctx, loaded) => {
          recorded.push({ ctx, names: loaded.map((s) => s.name) });
        },
        readSkillNoteSources: async () => ({ project: null, user: null, shared: null }),
        limitSkillNoteForLoad: (content) => ({
          content,
          truncated: false,
          sourceBytes: content.length,
          loadedBytes: content.length,
          omittedBytes: 0,
          limitBytes: 4096,
        }),
        bundledRoots: () => [],
      },
      workspace,
      "main",
      sessionKey,
    );
  }

  it("records every skill a load delivered, so the search and a tool's guide skip it", async () => {
    place("one");
    place("two");
    const recorded: Array<{ ctx: unknown; names: string[] }> = [];
    await recording(recorded).execute("call", { skill: "one" });
    await recording(recorded).execute("call", { skills: ["one", "two", "missing"] });
    expect(recorded).toEqual([
      { ctx: { agentId: "main", sessionKey: "agent:main:aa:chat-1" }, names: ["one"] },
      { ctx: { agentId: "main", sessionKey: "agent:main:aa:chat-1" }, names: ["one", "two"] },
    ]);
  });

  it("records nothing for a preview", async () => {
    place("one");
    const recorded: Array<{ ctx: unknown; names: string[] }> = [];
    await recording(recorded).execute("call", { skill: "one", preview: true });
    expect(recorded).toEqual([]);
  });
});
