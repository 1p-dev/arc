/**
 * The harness-model clean-up against the real `agent_harness` store (real SQLite, the test state directory): the pass
 * swallows its errors, so a write the store refused would leave it silently doing nothing. Reads the rows back.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { recordRemovedAccounts } from "./removed-accounts.js";
import { setRoutingDbPathForTests } from "./store.js";

const REMOVED = "vendor-off:via:cliproxy:a2";
const LIVE = "anthropic:via:cliproxy:a1";

let tempDir = "";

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
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-harness-store-"));
  setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("harness model clean-up against the real store", () => {
  it("a removal drops surviving-list dead entries, keeps model/modelSetBy, and the row still reads back valid", async () => {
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
      model: `vendor-off/model-x@${REMOVED}`,
      modelSetBy: "operator",
      models: [`anthropic/claude-opus-5-5@${LIVE}`],
      effort: "high",
    });
    expect(getAgentHarness("kept")).toEqual(before);
  });

  it("the boot pass cleans only recorded removals, keeps model/modelSetBy, and a second run changes nothing", async () => {
    await plant();
    expect(await cleanHarnessModelsOfAccountsNotInStore(new Set([LIVE]))).toEqual([]);
    recordRemovedAccounts([REMOVED], "operator");
    expect(await cleanHarnessModelsOfAccountsNotInStore(new Set([LIVE]))).toEqual(["robin"]);
    expect(getAgentHarness("robin")?.model).toBe(`vendor-off/model-x@${REMOVED}`);
    expect(getAgentHarness("robin")?.modelSetBy).toBe("operator");
    expect(getAgentHarness("robin")?.models).toEqual([`anthropic/claude-opus-5-5@${LIVE}`]);
    expect(await cleanHarnessModelsOfAccountsNotInStore(new Set([LIVE]))).toEqual([]);
  });
});
