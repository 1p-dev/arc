/**
 * Harness agents' model lists cleaned of a removed account's `@profile` entries (Use in Arc, T-1206): on a removal and
 * at boot, through the store's own writer, and no row written when nothing is dead.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "../agent-harness/store.js";
import {
  cleanHarnessModelsAfterAccountsRemoved,
  cleanHarnessModelsOfAccountsNotInStore,
} from "./removed-account-harness-models.js";
import { recordRemovedAccounts } from "./removed-accounts.js";
import { setRoutingDbPathForTests } from "./store.js";

const REMOVED = "vendor-off:via:cliproxy:a2";
const LIVE = "anthropic:via:cliproxy:a1";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-harness-models-"));
  setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function row(agentId: string, values: Partial<AgentHarnessRow>): AgentHarnessRow {
  return { ...defaultAgentHarnessRow(agentId, "claude"), ...values };
}

function rows(): AgentHarnessRow[] {
  return [
    row("both", {
      model: `vendor-off/model-x@${REMOVED}`,
      modelSetBy: "operator",
      models: [`vendor-off/model-x@${REMOVED}`, `anthropic/claude-opus-5-5@${LIVE}`, "openai/gpt-6"],
    }),
    row("list-only", {
      model: "openai/gpt-6",
      modelSetBy: "agent",
      models: [`vendor-off/model-x@${REMOVED}[high]`, "openai/gpt-6"],
    }),
    row("only-dead-list", {
      model: `vendor-off/model-x@${REMOVED}`,
      modelSetBy: "operator",
      models: [`vendor-off/model-x@${REMOVED}`],
    }),
    row("untouched", {
      model: `anthropic/claude-opus-5-5@${LIVE}`,
      modelSetBy: "operator",
      models: [`anthropic/claude-opus-5-5@${LIVE}`],
    }),
    row("bare", { model: null, models: [] }),
  ];
}

function harness() {
  const written: AgentHarnessRow[] = [];
  return {
    written,
    deps: {
      list: () => rows(),
      set: vi.fn(async (next: AgentHarnessRow) => {
        written.push(next);
      }),
    },
  };
}

describe("cleanHarnessModelsAfterAccountsRemoved", () => {
  it("drops dead entries while others survive, keeps model/modelSetBy, and never empties a list", async () => {
    const { deps, written } = harness();
    const changed = await cleanHarnessModelsAfterAccountsRemoved([REMOVED], {
      ...deps,
      profileIdsInStore: () => new Set([LIVE]),
    });
    expect(changed).toEqual(["both", "list-only"]);
    expect(written).toHaveLength(2);
    const both = written.find((next) => next.agentId === "both");
    expect(both?.models).toEqual([`anthropic/claude-opus-5-5@${LIVE}`, "openai/gpt-6"]);
    // Chosen model and who set it stay intact so session start refuses rather than falling back to default.
    expect(both?.model).toBe(`vendor-off/model-x@${REMOVED}`);
    expect(both?.modelSetBy).toBe("operator");
    const listOnly = written.find((next) => next.agentId === "list-only");
    expect(listOnly?.models).toEqual(["openai/gpt-6"]);
    expect(listOnly?.model).toBe("openai/gpt-6");
    expect(listOnly?.modelSetBy).toBe("agent");
    // A list that would become empty is left untouched so it never widens to "any model".
    expect(written.find((next) => next.agentId === "only-dead-list")).toBeUndefined();
    // Every other field of a changed row is kept.
    expect(both?.harness).toBe("claude");
    expect(both?.reach).toBe(defaultAgentHarnessRow("both", "claude").reach);
  });

  it("leaves an account the store still holds (a removal from another store), and does nothing for no ids", async () => {
    const { deps } = harness();
    expect(
      await cleanHarnessModelsAfterAccountsRemoved([REMOVED], { ...deps, profileIdsInStore: () => new Set([REMOVED]) }),
    ).toEqual([]);
    expect(await cleanHarnessModelsAfterAccountsRemoved([], { ...deps, profileIdsInStore: () => new Set() })).toEqual(
      [],
    );
    expect(deps.set).not.toHaveBeenCalled();
  });

  it("never throws when the store fails", async () => {
    const { deps } = harness();
    const failing = {
      ...deps,
      list: () => {
        throw new Error("db unavailable");
      },
      profileIdsInStore: () => new Set([LIVE]),
    };
    expect(await cleanHarnessModelsAfterAccountsRemoved([REMOVED], failing)).toEqual([]);
  });
});

describe("cleanHarnessModelsOfAccountsNotInStore", () => {
  it("cleans only entries whose missing account has a removal record, keeping model/modelSetBy and non-empty lists", async () => {
    const { deps, written } = harness();
    // Missing without a removal record: untouched.
    expect(await cleanHarnessModelsOfAccountsNotInStore(new Set([LIVE]), deps)).toEqual([]);
    expect(written).toEqual([]);

    recordRemovedAccounts([REMOVED], "operator");
    expect(await cleanHarnessModelsOfAccountsNotInStore(new Set([LIVE]), deps)).toEqual(["both", "list-only"]);
    expect(written.map((next) => next.agentId)).toEqual(["both", "list-only"]);
    expect(written.find((next) => next.agentId === "both")?.model).toBe(`vendor-off/model-x@${REMOVED}`);
    expect(written.find((next) => next.agentId === "both")?.modelSetBy).toBe("operator");
  });

  it("does nothing when the store holds no accounts, or holds every account named", async () => {
    recordRemovedAccounts([REMOVED], "operator");
    const { deps } = harness();
    expect(await cleanHarnessModelsOfAccountsNotInStore(new Set(), deps)).toEqual([]);
    expect(await cleanHarnessModelsOfAccountsNotInStore(new Set([LIVE, REMOVED]), deps)).toEqual([]);
    expect(deps.set).not.toHaveBeenCalled();
  });
});
