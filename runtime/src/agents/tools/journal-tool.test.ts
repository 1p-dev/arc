import { describe, expect, it } from "vitest";
import { JOURNAL_LIMITS } from "../../journal/fields.js";
import { ARC, arcServiceDeps, memoryJournal } from "../../journal/journal.test-helpers.js";
import type { JournalServiceDeps } from "../../journal/service.js";
import { getDefaultConfig, getEffectiveToolsConfig, type AgentRoleHint } from "../prompt-config/config.js";
import { ToolInputError } from "./common.js";
import { createJournalTool, JOURNAL_TOOL_MAX_BYTES, JOURNAL_TOOL_NAME } from "./journal-tool.js";
import { TOOLS_ANY_ACTIVE } from "./policy/agent-tool-groups.js";
import { getToolset } from "./registry/toolsets.js";
import { assertToolArguments } from "./tool-arguments.js";

/**
 * The `journal` tool through its public surface: the argument check every
 * model call goes through (`assertToolArguments`), then `execute`, against a
 * journal on its own database and a small arc of sessions.
 */

function setup() {
  const deps: JournalServiceDeps = arcServiceDeps(memoryJournal().store, () => Date.parse("2026-11-10T09:00:00Z"));
  const tool = (sessionKey: string | undefined) => createJournalTool({ sessionKey }, () => deps);
  let calls = 0;
  async function run(sessionKey: string | undefined, params: Record<string, unknown>) {
    const journal = tool(sessionKey);
    assertToolArguments(journal, params);
    calls += 1;
    const result = (await journal.execute(`call-${calls}`, params)) as { content: Array<{ text: string }> };
    return JSON.parse(result.content[0].text) as Record<string, unknown>;
  }
  return { tool, run };
}

describe("the journal tool", () => {
  it("writes an entry for the run's own session, and reads it back with times in ISO and empty fields left out", async () => {
    const { run } = setup();
    expect(
      await run(ARC.worker1.sessionKey, { action: "write", status: "active", note: "Building the store" }),
    ).toEqual({
      written: true,
      id: 1,
      at: "2026-11-10T09:00:00.000Z",
      who: "worker-one",
    });
    expect(await run(ARC.manager.sessionKey, { action: "read" })).toEqual({
      scope: "branch",
      entries: [
        {
          at: "2026-11-10T09:00:00.000Z",
          who: "worker-one",
          session: ARC.worker1.sessionKey,
          role: "worker",
          teams: ["team-build"],
          manager: ARC.manager.sessionKey,
          status: "active",
          note: "Building the store",
        },
      ],
    });
  });

  it.each(["sessionKey", "managerKey", "rootKey", "session", "manager"])(
    "a write that names its own %s is refused by the argument check, by name",
    (forged) => {
      const { tool } = setup();
      const params = { action: "write", status: "active", note: "x", [forged]: ARC.main.sessionKey };
      expect(() => assertToolArguments(tool(ARC.worker1.sessionKey), params)).toThrow(new RegExp(forged));
    },
  );

  it("a write that names who wrote it is refused: who filters a read, and the writer is this session", async () => {
    const { tool } = setup();
    await expect(
      tool(ARC.worker1.sessionKey).execute("call-1", { action: "write", status: "active", note: "x", who: "main" }),
    ).rejects.toThrow(/^write does not take who/);
    await expect(
      tool(ARC.worker1.sessionKey).execute("call-1", { action: "read", note: "x", files: ["a.ts"] }),
    ).rejects.toThrow(/^read does not take note, files/);
  });

  it("a write that names its team or role is refused: the journal stamps them from the session rows", async () => {
    const { tool } = setup();
    await expect(
      tool(ARC.worker1.sessionKey).execute("call-1", {
        action: "write",
        status: "active",
        note: "x",
        team: "team-other",
        role: "manager",
      }),
    ).rejects.toThrow(/^write does not take team, role/);
  });

  it("a forged identity that got past the check still writes as the run's session", async () => {
    const { tool, run } = setup();
    await tool(ARC.worker1.sessionKey).execute("call-x", {
      action: "write",
      status: "completed",
      note: "done",
      sessionKey: ARC.stranger.sessionKey,
      managerKey: ARC.stranger.sessionKey,
      rootKey: ARC.stranger.rootKey,
    });
    const read = await run(ARC.worker1.sessionKey, { action: "read" });
    expect(read.entries).toMatchObject([
      { who: "worker-one", session: ARC.worker1.sessionKey, manager: ARC.manager.sessionKey },
    ]);
  });

  it.each([
    ["status", { action: "write", note: "x" }],
    ["note", { action: "write", status: "active" }],
  ])("a write without %s is refused with an error naming it", async (field, params) => {
    const { tool } = setup();
    const call = tool(ARC.worker1.sessionKey).execute("call-1", params);
    await expect(call).rejects.toBeInstanceOf(ToolInputError);
    await expect(tool(ARC.worker1.sessionKey).execute("call-1", params)).rejects.toThrow(
      new RegExp(`^${field} is required`),
    );
  });

  it.each<[string, Record<string, unknown>]>([
    ["a status outside the five", { action: "write", status: "paused", note: "x" }],
    ["an oversized note", { action: "write", status: "active", note: "x".repeat(JOURNAL_LIMITS.noteChars + 1) }],
    [
      "a huge file list",
      { action: "write", status: "active", note: "x", files: Array.from({ length: 500 }, (_, i) => `f${i}.ts`) },
    ],
    ["an oversized path", { action: "write", status: "active", note: "x", files: ["a/".repeat(400)] }],
    ["a scope outside the three", { action: "read", scope: "everyone" }],
    ["a limit past the maximum", { action: "read", limit: JOURNAL_LIMITS.maxLimit + 1 }],
  ])("%s is refused before the tool runs", (_name, params) => {
    const { tool } = setup();
    expect(() => assertToolArguments(tool(ARC.worker1.sessionKey), params)).toThrow(/invalid_argument/);
  });

  it("a control character in a path is refused by the tool, naming the entry", async () => {
    const { tool } = setup();
    await expect(
      tool(ARC.worker1.sessionKey).execute("call-1", {
        action: "write",
        status: "active",
        note: "x",
        files: ["ok.ts", "evil\u001b[2J.ts"],
      }),
    ).rejects.toThrow(/^files\[1\] contains a control character/);
  });

  it("a repeat of the same tool call writes once", async () => {
    const { tool, run } = setup();
    const params = { action: "write", status: "active", note: "once" };
    await tool(ARC.worker1.sessionKey).execute("same-call", params);
    const again = await tool(ARC.worker1.sessionKey).execute("same-call", params);
    expect(JSON.parse((again as { content: Array<{ text: string }> }).content[0].text)).toMatchObject({
      duplicate: true,
    });
    expect((await run(ARC.worker1.sessionKey, { action: "read" })).entries).toHaveLength(1);
  });

  it("a read does not reach another tree unless it asks for everything", async () => {
    const { run } = setup();
    await run(ARC.stranger.sessionKey, { action: "write", status: "blocked", note: "elsewhere" });
    expect((await run(ARC.main.sessionKey, { action: "read", who: "stranger" })).entries).toEqual([]);
    expect((await run(ARC.main.sessionKey, { action: "read", scope: "tree", who: "stranger" })).entries).toEqual([]);
    expect((await run(ARC.main.sessionKey, { action: "read", scope: "all", who: "stranger" })).entries).toMatchObject([
      { who: "stranger", root: ARC.stranger.rootKey },
    ]);
  });

  it("a read hands the model at most its byte budget, and a cursor for the rest", async () => {
    const { run } = setup();
    for (let index = 0; index < 60; index += 1) {
      await run(ARC.worker1.sessionKey, {
        action: "write",
        status: "active",
        note: "x".repeat(JOURNAL_LIMITS.noteChars),
      });
    }
    const read = await run(ARC.worker1.sessionKey, { action: "read", limit: JOURNAL_LIMITS.maxLimit });
    expect(JSON.stringify(read.entries).length).toBeLessThanOrEqual(JOURNAL_TOOL_MAX_BYTES);
    expect(typeof read.next).toBe("string");
    const rest = await run(ARC.worker1.sessionKey, {
      action: "read",
      limit: JOURNAL_LIMITS.maxLimit,
      cursor: read.next,
    });
    expect((read.entries as unknown[]).length + (rest.entries as unknown[]).length).toBeLessThanOrEqual(60);
  });

  it("a run with no session cannot journal", async () => {
    const { tool } = setup();
    const result = await tool(undefined).execute("call-1", { action: "read" });
    expect(JSON.stringify(result)).toContain("no_session");
  });
});

describe("the journal tool's place", () => {
  it("is the arc toolset, which is loaded on demand and equips an arc session in one load", () => {
    // teammate_send: a coding agent holds it in place of teammate, and each
    // agent's load takes the one of the two its policy holds. lock came after
    // it, at the end, so no member's place moved.
    expect(getToolset("arc")?.tools).toEqual([
      JOURNAL_TOOL_NAME,
      "teammate",
      "oc_subagents",
      "timer",
      "pins",
      "teammate_send",
      "lock",
    ]);
    expect(TOOLS_ANY_ACTIVE).toContain(JOURNAL_TOOL_NAME);
  });

  it.each<AgentRoleHint>(["main", "coordinator", "worker", "engram", "passthrough", "sandbox"])(
    "is neither force-loaded nor hinted for a %s agent, so its tools array and prompt are unchanged",
    (role) => {
      const tools = getEffectiveToolsConfig(getDefaultConfig(role), role, role === "sandbox");
      expect(tools.forceLoaded).not.toContain(JOURNAL_TOOL_NAME);
      expect(tools.hinted).not.toContain(JOURNAL_TOOL_NAME);
    },
  );
});
