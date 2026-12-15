import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "./store.js";

/**
 * The sign-in home column of the agent_harness store (T-1215): a home written comes back as written, null clears it,
 * and a stored value that is no valid folder name, or a row written before the column, reads as the account's own home.
 */

function antigravity(signInHome: string | null) {
  return { ...defaultAgentHarnessRow("agy-pc", "antigravity"), machine: "workstation1", signInHome };
}

beforeEach(() => {
  closePlayerOneDb();
});

afterEach(() => {
  closePlayerOneDb();
});

describe("the sign-in home of a harness agent's row", () => {
  it("gives back a home as written, and null clears it", async () => {
    await setAgentHarness(antigravity("agy2-home"));
    expect(getAgentHarness("agy-pc")).toEqual(antigravity("agy2-home"));
    await setAgentHarness(antigravity(null));
    expect(getAgentHarness("agy-pc")?.signInHome).toBeNull();
  });

  it("reads a stored value that is no valid folder name as no home", async () => {
    await setAgentHarness(antigravity("agy2-home"));
    for (const bad of ["../x", ".gemini", "a/b", "a~b", ""]) {
      getPlayerOneDb().prepare("UPDATE agent_harness SET sign_in_home = ? WHERE agent_id = ?").run(bad, "agy-pc");
      expect(getAgentHarness("agy-pc")?.signInHome).toBeNull();
    }
  });

  it("writes no invalid home it is handed", async () => {
    await setAgentHarness(antigravity("../x"));
    const stored = getPlayerOneDb()
      .prepare("SELECT sign_in_home FROM agent_harness WHERE agent_id = ?")
      .get("agy-pc") as { sign_in_home: string | null };
    expect(stored.sign_in_home).toBeNull();
  });

  it("reads a row written without the column as no home", () => {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO agent_harness (agent_id, harness, machine, account, reach, read_only, model, models_json, mcp_servers_json, created_at, updated_at)
         VALUES ('old-agy', 'antigravity', 'workstation1', 'arc', 'folder', 0, NULL, '[]', '[]', '2026-11-21T00:00:00.000Z', '2026-11-21T00:00:00.000Z')`,
      )
      .run();
    expect(getAgentHarness("old-agy")).toMatchObject({ harness: "antigravity", signInHome: null });
  });
});
