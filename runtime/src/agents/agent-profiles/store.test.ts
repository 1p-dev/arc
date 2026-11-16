import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import {
  deleteAgentProfileRow,
  listStoredAgentProfileRows,
  readAgentProfileRow,
  recordChosenAgentProfile,
  recordGuessedAgentProfile,
  writeGuessedAgentProfiles,
} from "./store.js";

/**
 * The agent_profiles store: a chosen row is the one thing the boot's fill can
 * never write over or remove, and a value a later image stored is kept as it
 * is. A guess replaces a chosen row only when it is recorded for one agent by
 * name: at its registration, or when its tool override is cleared.
 */

function stamps(agentId: string): { created_at: string; updated_at: string } {
  return getPlayerOneDb()
    .prepare("SELECT created_at, updated_at FROM agent_profiles WHERE agent_id = ?")
    .get(agentId) as { created_at: string; updated_at: string };
}

function plant(agentId: string, profile: string, workerKind: string | null, provenance: string): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO agent_profiles (agent_id, profile, worker_kind, provenance, created_at, updated_at)
       VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(agentId, profile, workerKind, provenance);
}

beforeEach(() => {
  closePlayerOneDb();
});

afterEach(() => {
  closePlayerOneDb();
});

describe("agent_profiles store", () => {
  it("reads no row for an agent that has none", () => {
    expect(readAgentProfileRow("scout")).toBeUndefined();
    expect(listStoredAgentProfileRows()).toEqual([]);
  });

  it("records a chosen profile, with its worker kind, and replaces it when chosen again", async () => {
    await recordChosenAgentProfile({ agentId: "scout", profile: "worker", workerKind: "designer" });
    expect(readAgentProfileRow("scout")).toEqual({
      agentId: "scout",
      profile: "worker",
      workerKind: "designer",
      provenance: "chosen",
    });
    await recordChosenAgentProfile({ agentId: "scout", profile: "coordinator" });
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "coordinator", provenance: "chosen" });
    expect(listStoredAgentProfileRows()).toHaveLength(1);
  });

  it("writes a guess for an agent with no row and refreshes a guess that changed", async () => {
    expect(await writeGuessedAgentProfiles({ guesses: [{ agentId: "scout", profile: "worker" }] })).toBe(1);
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "worker", provenance: "guessed" });
    expect(
      await writeGuessedAgentProfiles({ guesses: [{ agentId: "scout", profile: "worker", workerKind: "writer" }] }),
    ).toBe(1);
    expect(readAgentProfileRow("scout")).toMatchObject({ profile: "worker", workerKind: "writer" });
    expect(await writeGuessedAgentProfiles({ guesses: [{ agentId: "scout", profile: "coordinator" }] })).toBe(1);
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "coordinator", provenance: "guessed" });
  });

  it("writes nothing for a guess the row already holds", async () => {
    plant("scout", "worker", "general", "guessed");
    const before = stamps("scout");
    expect(
      await writeGuessedAgentProfiles({ guesses: [{ agentId: "scout", profile: "worker", workerKind: "general" }] }),
    ).toBe(0);
    expect(stamps("scout")).toEqual(before);
    expect(await writeGuessedAgentProfiles({ guesses: [] })).toBe(0);
  });

  it("never lets a guess write over or remove a chosen row", async () => {
    await recordChosenAgentProfile({ agentId: "scout", profile: "coordinator" });
    const before = stamps("scout");
    expect(
      await writeGuessedAgentProfiles({ guesses: [{ agentId: "scout", profile: "worker" }], gone: ["scout"] }),
    ).toBe(0);
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "coordinator", provenance: "chosen" });
    expect(stamps("scout")).toEqual(before);
  });

  it("lets a choice replace a guess, keeping when the row was first written", async () => {
    plant("scout", "worker", null, "guessed");
    await recordChosenAgentProfile({ agentId: "scout", profile: "main" });
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "main", provenance: "chosen" });
    expect(stamps("scout").created_at).toBe("2026-01-01T00:00:00.000Z");
    expect(stamps("scout").updated_at).not.toBe("2026-01-01T00:00:00.000Z");
  });

  it("keeps a profile a later image chose: it reads as no row here and no guess replaces it", async () => {
    plant("builder", "a-profile-a-later-image-added", "a-kind-a-later-image-added", "chosen");
    expect(readAgentProfileRow("builder")).toBeUndefined();
    expect(await writeGuessedAgentProfiles({ guesses: [{ agentId: "builder", profile: "worker" }] })).toBe(0);
    expect(listStoredAgentProfileRows()).toEqual([
      {
        agentId: "builder",
        profile: "a-profile-a-later-image-added",
        workerKind: "a-kind-a-later-image-added",
        provenance: "chosen",
      },
    ]);
  });

  it("reads a known profile with a kind this image does not know as the profile alone", () => {
    plant("scout", "worker", "a-kind-a-later-image-added", "chosen");
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "worker", provenance: "chosen" });
  });

  it("removes the guessed rows of agents that are gone, and only those", async () => {
    plant("left", "worker", null, "guessed");
    plant("stays", "worker", null, "guessed");
    expect(await writeGuessedAgentProfiles({ guesses: [], gone: ["left", "never-had-a-row"] })).toBe(1);
    expect(listStoredAgentProfileRows().map((row) => row.agentId)).toEqual(["stays"]);
  });

  it("deletes an agent's row, chosen or guessed, and nobody else's", async () => {
    await recordChosenAgentProfile({ agentId: "scout", profile: "coordinator" });
    plant("nova", "public", null, "guessed");
    plant("stays", "worker", null, "guessed");
    deleteAgentProfileRow("scout");
    deleteAgentProfileRow("nova");
    deleteAgentProfileRow("never-had-a-row");
    expect(listStoredAgentProfileRows().map((row) => row.agentId)).toEqual(["stays"]);
  });

  it("keeps one row for an id however it is spelled: a turn spells it in lower case", async () => {
    // A hand-written registration may say "Scout"; its session keys say "scout".
    await recordChosenAgentProfile({ agentId: "Scout", profile: "coordinator" });
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "coordinator", provenance: "chosen" });
    expect(readAgentProfileRow("SCOUT")?.profile).toBe("coordinator");
    expect(await writeGuessedAgentProfiles({ guesses: [{ agentId: "Nova", profile: "worker" }] })).toBe(1);
    expect(listStoredAgentProfileRows().map((row) => row.agentId)).toEqual(["nova", "scout"]);
    deleteAgentProfileRow("ScOuT");
    expect(readAgentProfileRow("scout")).toBeUndefined();
  });

  it("keys no row by an empty id, which is nobody's and never the default agent's", async () => {
    await recordChosenAgentProfile({ agentId: "main", profile: "main" });
    expect(readAgentProfileRow("")).toBeUndefined();
    deleteAgentProfileRow("  ");
    expect(readAgentProfileRow("main")?.profile).toBe("main");
  });

  it("records a guess over whatever row the agent had, a chosen one included, and touches no other agent's", async () => {
    await recordChosenAgentProfile({ agentId: "scout", profile: "main" });
    await recordChosenAgentProfile({ agentId: "nova", profile: "coordinator" });
    await recordGuessedAgentProfile({ agentId: "scout", profile: "worker", workerKind: "writer" });
    expect(readAgentProfileRow("scout")).toEqual({
      agentId: "scout",
      profile: "worker",
      workerKind: "writer",
      provenance: "guessed",
    });
    expect(readAgentProfileRow("nova")).toMatchObject({ profile: "coordinator", provenance: "chosen" });
    // An agent with no row gets one, keyed as a turn spells its id.
    await recordGuessedAgentProfile({ agentId: "Pip", profile: "public" });
    expect(readAgentProfileRow("pip")).toEqual({ agentId: "pip", profile: "public", provenance: "guessed" });
    expect(listStoredAgentProfileRows()).toHaveLength(3);
  });

  it("leaves a guessed row that already says the same as it is", async () => {
    await recordGuessedAgentProfile({ agentId: "scout", profile: "worker", workerKind: "general" });
    getPlayerOneDb().exec("UPDATE agent_profiles SET updated_at = 'first' WHERE agent_id = 'scout'");
    await recordGuessedAgentProfile({ agentId: "scout", profile: "worker", workerKind: "general" });
    expect(stamps("scout").updated_at).toBe("first");
    await recordGuessedAgentProfile({ agentId: "scout", profile: "worker" });
    expect(stamps("scout").updated_at).not.toBe("first");
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "worker", provenance: "guessed" });
  });

  it("throws when the table cannot be written, for the caller to decide what that costs", async () => {
    getPlayerOneDb().exec("DROP TABLE agent_profiles");
    expect(() => deleteAgentProfileRow("scout")).toThrow(/no such table/);
    await expect(recordGuessedAgentProfile({ agentId: "scout", profile: "worker" })).rejects.toThrow(/no such table/);
  });
});
