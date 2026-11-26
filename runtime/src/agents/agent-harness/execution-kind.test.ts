import { afterEach, describe, expect, it } from "vitest";
import { harnessDefinition } from "../../canon/harnesses/index.js";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { isHarnessAgent, readHarnessAgentIds, registeredExecutionKind, rosterHarnessOf } from "./execution-kind.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

/**
 * A harness agent is `acp` in the roster because its row says so; a row never
 * makes a remote agent, or one of a kind this build cannot read, local.
 */

afterEach(() => {
  closePlayerOneDb();
});

describe("a registration's execution kind with its harness row", () => {
  it("is acp for a harness agent whose registration declares the local kind", () => {
    expect(registeredExecutionKind(undefined, true)).toBe("acp");
    expect(registeredExecutionKind({ type: "embedded" }, true)).toBe("acp");
    expect(registeredExecutionKind(undefined, false)).toBe("embedded");
  });

  it("keeps what any other registration declares", () => {
    expect(registeredExecutionKind({ type: "a2a" }, true)).toBe("a2a");
    expect(registeredExecutionKind({ type: "acp" }, false)).toBe("acp");
    expect(registeredExecutionKind({ type: "warp-drive" }, true)).toBeNull();
  });

  // Frank, 22 Nov 2026: Pi is no harness any more. An agent a row still names it for stays a harness agent, so a
  // teammate start or a chat of it goes to the harness doors, which refuse it with the notice, and none runs it as an
  // ordinary agent; the roster, which lists what can run, leaves it out.
  it("counts an agent on a harness this image no longer runs as a harness agent, and lists it as none", () => {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO agent_harness (agent_id, harness, machine, account, reach, read_only, model, models_json, mcp_servers_json, created_at, updated_at)
         VALUES ('pip', 'pi', NULL, 'arc', 'folder', 0, NULL, '[]', '[]', '2026-11-21T00:00:00.000Z', '2026-11-21T00:00:00.000Z')`,
      )
      .run();
    expect(isHarnessAgent("pip")).toBe(true);
    expect(isHarnessAgent("scout")).toBe(false);
    expect(readHarnessAgentIds().has("pip")).toBe(false);
  });

  // It drops the table: the last test in this file to read the database.
  it("lists every harness agent, and none while the rows cannot be read", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    await setAgentHarness(defaultAgentHarnessRow("Quill", "codex"));
    expect([...readHarnessAgentIds()].toSorted()).toEqual(["quill", "robin"]);
    getPlayerOneDb().exec("DROP TABLE agent_harness");
    expect(readHarnessAgentIds().size).toBe(0);
  });
});

// Lane K's agent page reads the roster's harness block for every agent, so it carries what the agent may change,
// and the block still fits the wire schema `agents.list` answers by (which takes no field it does not name).
describe("the roster's harness view", () => {
  it("carries mayChange, read through the scope mapping, and fits the agents.list schema", async () => {
    const { Value } = await import("@sinclair/typebox/value");
    const { AgentsListResultSchema } = await import("../../gateway/protocol/schema/agents-models-skills.js");
    const row = { ...defaultAgentHarnessRow("robin", "claude"), machine: "studio" };
    for (const [settings, mayChange] of [
      [{ reach: "folder", readOnly: true }, "nothing"],
      [{ reach: "folder", readOnly: false }, "folder"],
      [{ reach: "computer", readOnly: false }, "anything"],
    ] as const) {
      const view = rosterHarnessOf({ ...row, ...settings });
      expect(view.mayChange).toBe(mayChange);
      const listed = {
        defaultId: "main",
        mainKey: "main",
        scope: "per-sender",
        agents: [{ id: "robin", harness: view }],
      };
      expect(
        Value.Check(AgentsListResultSchema, listed),
        JSON.stringify([...Value.Errors(AgentsListResultSchema, listed)]),
      ).toBe(true);
    }
  });
});

describe("the roster's harness block on its own sign-in", () => {
  // T-8a41d2c6e07b: Antigravity CLI's built-in profile is in no list Arc gives (`readRoutingProfiles` skips a harness
  // with no endpoint), so its page drew "antigravity (no longer there)" unless the block says it takes no profile.
  it("says an agent on its own sign-in takes no routing profile, fitting the agents.list schema, and no other does", async () => {
    const { Value } = await import("@sinclair/typebox/value");
    const { AgentsListResultSchema } = await import("../../gateway/protocol/schema/agents-models-skills.js");
    const agy = rosterHarnessOf({ ...defaultAgentHarnessRow("agy-pc", "antigravity"), machine: "host.example.com" });

    expect(agy).toMatchObject({ id: "antigravity", ownSignIn: true });
    const listed = {
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      agents: [{ id: "agy-pc", harness: agy }],
    };
    expect(
      Value.Check(AgentsListResultSchema, listed),
      JSON.stringify([...Value.Errors(AgentsListResultSchema, listed)]),
    ).toBe(true);
    for (const harness of ["claude", "codex", "kimi", "opencode", "gemini", "copilot"] as const) {
      expect(rosterHarnessOf(defaultAgentHarnessRow("robin", harness))).not.toHaveProperty("ownSignIn");
    }
  });
});

describe("the roster's harness block", () => {
  it("carries the harness's name and mark from its definition, so no page keeps a table of harnesses", () => {
    const claude = rosterHarnessOf(defaultAgentHarnessRow("robin", "claude"));
    const kimi = rosterHarnessOf(defaultAgentHarnessRow("kite", "kimi"));

    expect(claude).toMatchObject({
      id: "claude",
      displayName: "Claude Code",
      logo: "/harness-logos/claude.svg",
      avatarTint: harnessDefinition("claude").avatarTint,
    });
    expect(kimi).toMatchObject({ id: "kimi", displayName: "Kimi Code" });
  });

  it("says a harness with no mark has none, and names one Arc does not define by its id", () => {
    const opencode = rosterHarnessOf(defaultAgentHarnessRow("oak", "opencode"));
    const future = rosterHarnessOf({ ...defaultAgentHarnessRow("fox", "claude"), harness: "futurecode" as never });

    expect(opencode).not.toHaveProperty("logo");
    // No mark, so no tint to draw one on.
    expect(opencode).not.toHaveProperty("avatarTint");
    expect(future).toMatchObject({ id: "futurecode", displayName: "futurecode", seeded: false });
    expect(future).not.toHaveProperty("logo");
  });

  it("marks the two seeded agents on their own harnesses, and no other agent, whatever its id", () => {
    expect(rosterHarnessOf(defaultAgentHarnessRow("claude", "claude")).seeded).toBe(true);
    expect(rosterHarnessOf(defaultAgentHarnessRow("codex", "codex")).seeded).toBe(true);
    // An agent a person made, and one that took a seeded id on another harness.
    expect(rosterHarnessOf(defaultAgentHarnessRow("robin", "claude")).seeded).toBe(false);
    expect(rosterHarnessOf(defaultAgentHarnessRow("claude", "codex")).seeded).toBe(false);
  });
});
