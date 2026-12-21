/**
 * The harness-model clean-up against the real `agent_harness` store (real SQLite, the test state directory): the pass
 * swallows its errors, so a write the store refused would leave it silently doing nothing. Reads the rows back.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import {
  defaultAgentHarnessRow,
  getAgentHarness,
  listAgentHarnesses,
  setAgentHarness,
} from "../agent-harness/store.js";
import {
  cleanHarnessModelsAfterAccountsRemoved,
  cleanHarnessModelsOfAccountsNotInStore,
} from "./removed-account-harness-models.js";

const REMOVED = "vendor-off:via:cliproxy:a2";
const LIVE = "anthropic:via:cliproxy:a1";

async function plant(): Promise<void> {
  await setAgentHarness({
    ...defaultAgentHarnessRow("robin", "claude"),
    model: `vendor-off/model-x@${REMOVED}`,
    modelSetBy: "operator",
    models: [`vendor-off/model-x@${REMOVED}`, `anthropic/claude-opus-5-5@${LIVE}`],
    effort: "high",
  });
  await setAgentHarness({
    ...defaultAgentHarnessRow("kept", "codex"),
    model: "gpt-5.5",
    modelSetBy: "agent",
    models: ["gpt-5.5"],
  });
}

beforeEach(() => {
  closePlayerOneDb();
});

afterEach(() => {
  closePlayerOneDb();
});

describe("harness model clean-up against the real store", () => {
  it("a removal drops the dead entries, clears the chosen model, and the row still reads back valid", async () => {
    await plant();
    const before = getAgentHarness("kept");
    const changed = await cleanHarnessModelsAfterAccountsRemoved([REMOVED], {
      list: listAgentHarnesses,
      set: setAgentHarness,
      profileIdsInStore: () => new Set([LIVE]),
    });
    expect(changed).toEqual(["robin"]);
    expect(getAgentHarness("robin")).toEqual({
      ...defaultAgentHarnessRow("robin", "claude"),
      model: null,
      modelSetBy: null,
      models: [`anthropic/claude-opus-5-5@${LIVE}`],
      effort: "high",
    });
    expect(getAgentHarness("kept")).toEqual(before);
  });

  it("the boot pass cleans a stale row the same way, and a second run changes nothing", async () => {
    await plant();
    expect(await cleanHarnessModelsOfAccountsNotInStore(new Set([LIVE]))).toEqual(["robin"]);
    expect(getAgentHarness("robin")?.model).toBeNull();
    expect(getAgentHarness("robin")?.models).toEqual([`anthropic/claude-opus-5-5@${LIVE}`]);
    expect(await cleanHarnessModelsOfAccountsNotInStore(new Set([LIVE]))).toEqual([]);
  });
});
