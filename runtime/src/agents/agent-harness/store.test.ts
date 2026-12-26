import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import {
  type AgentHarnessRow,
  defaultAgentHarnessRow,
  getAgentHarness,
  getAgentHarnessOrUnavailable,
  listAgentHarnesses,
  listUnavailableAgentHarnesses,
  removeAgentHarness,
  setAgentHarness,
} from "./store.js";

/**
 * The agent_harness store: a row says which harness an agent's chats run on,
 * and what it says comes back as written. A harness, account or reach this
 * image cannot act on reads as no row, so an agent is a harness agent only on
 * facts this image understands.
 */

function plant(values: {
  agentId: string;
  harness: string;
  account?: string;
  reach?: string;
  models?: string;
  servers?: string;
}): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO agent_harness (agent_id, harness, machine, account, reach, read_only, model, models_json, mcp_servers_json, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, 0, NULL, ?, ?, '2026-11-21T00:00:00.000Z', '2026-11-21T00:00:00.000Z')`,
    )
    .run(
      values.agentId,
      values.harness,
      values.account ?? "arc",
      values.reach ?? "folder",
      values.models ?? "[]",
      values.servers ?? "[]",
    );
}

beforeEach(() => {
  closePlayerOneDb();
});

afterEach(() => {
  closePlayerOneDb();
});

describe("agent_harness store", () => {
  it("reads no row for an agent that is no harness agent", () => {
    expect(getAgentHarness("scout")).toBeUndefined();
    expect(listAgentHarnesses()).toEqual([]);
  });

  it("gives back every field as it was written, and a second write replaces the first", async () => {
    const robin: AgentHarnessRow = {
      agentId: "robin",
      harness: "codex",
      machine: "runner-host",
      reach: "computer",
      readOnly: true,
      model: "gpt-5.5",
      models: ["gpt-5.5", "gpt-5.5-mini"],
      mcpServers: ["github", "linear"],
      effort: "xhigh",
      modelSetBy: "agent",
      routingProfile: "gpt-coding",
      seat: null,
      signInHome: null,
    };
    await setAgentHarness(robin);
    expect(getAgentHarness("robin")).toEqual(robin);

    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    expect(getAgentHarness("robin")).toEqual({
      agentId: "robin",
      harness: "claude",
      machine: null,
      reach: "folder",
      readOnly: false,
      model: null,
      models: [],
      mcpServers: [],
      effort: null,
      modelSetBy: null,
      routingProfile: null,
      seat: null,
      signInHome: null,
    });
    expect(listAgentHarnesses()).toHaveLength(1);
  });

  it("keeps a machine seat and a sign-in home side by side, each in its own column", async () => {
    const agy: AgentHarnessRow = {
      ...defaultAgentHarnessRow("agy", "antigravity"),
      machine: "pc",
      reach: "computer",
      seat: { resource: "machine:pc-agy", seats: 2, onFull: "refuse", waitMinutes: 5 },
      signInHome: "agy2-home",
    };
    await setAgentHarness(agy);
    expect(getAgentHarness("agy")).toEqual(agy);
    expect(
      getPlayerOneDb().prepare("SELECT seat_json, sign_in_home FROM agent_harness WHERE agent_id = 'agy'").get(),
    ).toEqual({
      seat_json: JSON.stringify(agy.seat),
      sign_in_home: "agy2-home",
    });

    await setAgentHarness({ ...agy, seat: null });
    expect(getAgentHarness("agy")).toMatchObject({ seat: null, signInHome: "agy2-home" });
    await setAgentHarness({ ...agy, signInHome: null });
    expect(getAgentHarness("agy")).toMatchObject({ seat: agy.seat, signInHome: null });
  });

  it("persists routingProfileSetBy alongside routingProfile and clears it when routingProfile is null", async () => {
    const byAgent: AgentHarnessRow = {
      ...defaultAgentHarnessRow("robin", "claude"),
      routingProfile: "op-list",
      routingProfileSetBy: "agent",
    };
    await setAgentHarness(byAgent);
    expect(getAgentHarness("robin")).toMatchObject({ routingProfile: "op-list", routingProfileSetBy: "agent" });

    await setAgentHarness({ ...byAgent, routingProfileSetBy: "operator" });
    expect(getAgentHarness("robin")).toMatchObject({ routingProfile: "op-list", routingProfileSetBy: "operator" });

    await setAgentHarness({ ...byAgent, routingProfile: null, routingProfileSetBy: "agent" });
    const cleared = getAgentHarness("robin");
    expect(cleared?.routingProfile).toBeNull();
    expect(cleared?.routingProfileSetBy).toBeUndefined();
  });

  // Lane W, 22 Nov 2026: every harness runs through Arc. A row an older build stored as its harness's own login reads as
  // every row does, and every write stores Arc's, which an older image reads the same way.
  it("reads a row stored on its harness's own login as any other, and writes Arc's account", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    getPlayerOneDb().prepare("UPDATE agent_harness SET account = 'own' WHERE agent_id = 'robin'").run();
    expect(getAgentHarness("robin")).toEqual(defaultAgentHarnessRow("robin", "claude"));
    await setAgentHarness({ ...defaultAgentHarnessRow("robin", "claude"), model: "anthropic/claude-opus-5-5" });
    const stored = getPlayerOneDb().prepare("SELECT account FROM agent_harness WHERE agent_id = 'robin'").get() as {
      account: string;
    };
    expect(stored.account).toBe("arc");
  });

  it("keys a mixed-case registration's row as its turns spell the id", async () => {
    await setAgentHarness(defaultAgentHarnessRow("Robin", "claude"));
    expect(getAgentHarness("robin")?.agentId).toBe("robin");
    expect(getAgentHarness("ROBIN")?.harness).toBe("claude");
    removeAgentHarness("Robin");
    expect(getAgentHarness("robin")).toBeUndefined();
  });

  it("reads a harness a later image added as no row, and keeps it stored as it is", () => {
    plant({ agentId: "later", harness: "some-future-harness" });
    expect(getAgentHarness("later")).toBeUndefined();
    expect(listAgentHarnesses()).toEqual([]);
    const stored = getPlayerOneDb().prepare("SELECT harness FROM agent_harness WHERE agent_id = 'later'").get() as {
      harness: string;
    };
    expect(stored.harness).toBe("some-future-harness");
  });

  // Frank, 22 Nov 2026: Pi is no harness any more; Frank, 15 Dec 2026 (D-1215): Gemini CLI is removed too. An agent
  // stored on either reads as no harness row, so nothing runs it as a harness, and as an unavailable harness agent to
  // the doors that say why it cannot start; never a crash.
  it("reads a row on a harness this image no longer runs as unavailable, naming what it stored", () => {
    plant({ agentId: "pip", harness: "pi" });
    plant({ agentId: "gemini-code", harness: "gemini" });
    expect(getAgentHarness("pip")).toBeUndefined();
    expect(getAgentHarness("gemini-code")).toBeUndefined();
    expect(listAgentHarnesses()).toEqual([]);
    expect(listUnavailableAgentHarnesses()).toEqual([
      { agentId: "gemini-code", harness: "gemini" },
      { agentId: "pip", harness: "pi" },
    ]);
    expect(getAgentHarnessOrUnavailable("pip")).toEqual({ unavailable: "pi" });
    expect(getAgentHarnessOrUnavailable("gemini-code")).toEqual({ unavailable: "gemini" });
    expect(getAgentHarnessOrUnavailable("scout")).toBeUndefined();
    plant({ agentId: "robin", harness: "codex" });
    expect(getAgentHarnessOrUnavailable("robin")).toMatchObject({
      agentId: "robin",
      harness: "codex",
    });
  });

  it("refuses to store a reach or an account it cannot reason about", () => {
    expect(() => plant({ agentId: "wide", harness: "claude", reach: "everywhere" })).toThrow(/CHECK/);
    expect(() => plant({ agentId: "who", harness: "claude", account: "borrowed" })).toThrow(/CHECK/);
  });

  it("reads lists it cannot parse, or that hold other than names, as none", () => {
    plant({ agentId: "torn", harness: "claude", models: "[not json", servers: '["github", 7, "", null]' });
    expect(getAgentHarness("torn")).toMatchObject({ models: [], mcpServers: ["github"] });
  });

  it("refuses a row without an agent id, and an empty id reads and removes nothing", async () => {
    await expect(setAgentHarness(defaultAgentHarnessRow("  ", "claude"))).rejects.toThrow(/agent's id/);
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    expect(getAgentHarness("")).toBeUndefined();
    removeAgentHarness("");
    expect(listAgentHarnesses()).toHaveLength(1);
  });

  it("removes only the named agent's row", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    await setAgentHarness(defaultAgentHarnessRow("kit", "codex"));
    removeAgentHarness("robin");
    expect(listAgentHarnesses().map((row) => row.agentId)).toEqual(["kit"]);
  });
});
