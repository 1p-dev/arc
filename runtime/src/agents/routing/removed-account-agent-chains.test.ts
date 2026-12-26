/**
 * Agents' model settings cleaned of a removed account's `@profile` entries at boot (Use in Arc, T-1206): the shape the
 * virtual-account migration writes (`upstream/model@<router account>` in an agent's fallbacks), through the config's
 * locked writer, and nothing written when nothing is dead.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SKIP_WRITE } from "../../config/mutate.js";
import {
  cleanAgentChainsInConfig,
  cleanAgentChainsOfAccountsNotInStore,
  configNamesRemovedAccounts,
} from "./removed-account-agent-chains.js";
import { recordRemovedAccounts } from "./removed-accounts.js";
import { setRoutingDbPathForTests } from "./store.js";

const REMOVED = "vendor-off:via:cliproxy:a2";
const LIVE = "anthropic:via:cliproxy:a1";
const gone = (profileId: string) => profileId === REMOVED;

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-agent-chains-"));
  setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function config(): Record<string, unknown> {
  return {
    agents: {
      defaults: {
        model: { primary: "anthropic/claude-opus-5-5", fallbacks: [`vendor-off/model-x@${REMOVED}`, "openai/gpt-6"] },
        subagents: { model: `vendor-off/model-x@${REMOVED}[high]` },
      },
      list: [
        {
          id: "planner",
          model: { primary: `vendor-off/model-x@${REMOVED}`, fallbacks: [`anthropic/claude-opus-5-5@${LIVE}`] },
        },
        { id: "only-removed", model: { primary: `vendor-off/model-x@${REMOVED}` } },
        { id: "untouched", model: { primary: "openai/gpt-6", fallbacks: [`anthropic/claude-opus-5-5@${LIVE}`] } },
      ],
    },
    models: { providers: { "vendor-off": { note: `vendor-off/model-x@${REMOVED}` } } },
  };
}

describe("cleanAgentChainsInConfig", () => {
  it("drops dead fallbacks only, never promotes over or deletes a dead primary, and leaves other settings alone", () => {
    const held = config();
    expect(cleanAgentChainsInConfig(held, gone)).toBe(1);
    const agents = held.agents as {
      defaults: Record<string, unknown>;
      list: Array<Record<string, unknown>>;
    };
    expect(agents.defaults.model).toEqual({ primary: "anthropic/claude-opus-5-5", fallbacks: ["openai/gpt-6"] });
    // String model settings and dead primaries are kept intact so the turn refuses with a fix line.
    expect(agents.defaults.subagents).toEqual({ model: `vendor-off/model-x@${REMOVED}[high]` });
    expect(agents.list[0]?.model).toEqual({
      primary: `vendor-off/model-x@${REMOVED}`,
      fallbacks: [`anthropic/claude-opus-5-5@${LIVE}`],
    });
    expect(agents.list[1]?.model).toEqual({ primary: `vendor-off/model-x@${REMOVED}` });
    expect(agents.list[2]?.model).toEqual({
      primary: "openai/gpt-6",
      fallbacks: [`anthropic/claude-opus-5-5@${LIVE}`],
    });
    // Outside the agents' model settings nothing is read or written.
    expect(held.models).toEqual(config().models);
  });

  it("answers whether anything is dead without touching the config", () => {
    const held = config();
    expect(configNamesRemovedAccounts(held, gone)).toBe(true);
    expect(held).toEqual(config());
    expect(configNamesRemovedAccounts(held, () => false)).toBe(false);
  });
});

describe("cleanAgentChainsOfAccountsNotInStore", () => {
  it("writes only for accounts with a removal record, drops dead fallbacks only, and keeps dead primaries", async () => {
    const written: Array<Record<string, unknown>> = [];
    const mutateConfig = vi.fn(
      async (
        mutator: (c: Record<string, unknown>) => unknown,
        opts?: { nothingToWrite?: (c: Record<string, unknown>) => boolean },
      ) => {
        const fresh = config();
        if (opts?.nothingToWrite?.(fresh)) {
          return SKIP_WRITE;
        }
        const result = mutator(fresh);
        if (result !== SKIP_WRITE) {
          written.push(fresh);
        }
        return result;
      },
    );
    // Missing without a removal record: untouched.
    expect(
      await cleanAgentChainsOfAccountsNotInStore(new Set([LIVE, "anthropic:default"]), {
        mutateConfig: mutateConfig as never,
      }),
    ).toBe(0);
    expect(written).toHaveLength(0);

    recordRemovedAccounts([REMOVED], "operator");
    const changed = await cleanAgentChainsOfAccountsNotInStore(new Set([LIVE, "anthropic:default"]), {
      mutateConfig: mutateConfig as never,
    });
    expect(changed).toBe(1);
    expect(written).toHaveLength(1);
    const writtenAgents = written[0]?.agents as {
      defaults: { model: { primary: string; fallbacks: string[] } };
      list: Array<{ model?: { primary?: string; fallbacks?: string[] } }>;
    };
    expect(writtenAgents.defaults.model.fallbacks).toEqual(["openai/gpt-6"]);
    // Dead primary stays intact (no promotion or deletion).
    expect(writtenAgents.list[0]?.model?.primary).toBe(`vendor-off/model-x@${REMOVED}`);
    expect(writtenAgents.list[1]?.model?.primary).toBe(`vendor-off/model-x@${REMOVED}`);
  });

  it("takes no lock and writes nothing when nothing is dead, or when the store holds no accounts", async () => {
    recordRemovedAccounts([REMOVED], "operator");
    const mutator = vi.fn();
    const mutateConfig = vi.fn(
      async (
        m: (c: Record<string, unknown>) => unknown,
        opts?: { nothingToWrite?: (c: Record<string, unknown>) => boolean },
      ) => {
        if (opts?.nothingToWrite?.(config())) {
          return SKIP_WRITE;
        }
        mutator();
        return m(config());
      },
    );
    expect(
      await cleanAgentChainsOfAccountsNotInStore(new Set([REMOVED, LIVE]), { mutateConfig: mutateConfig as never }),
    ).toBe(0);
    expect(mutator).not.toHaveBeenCalled();
    expect(await cleanAgentChainsOfAccountsNotInStore(new Set(), { mutateConfig: mutateConfig as never })).toBe(0);
    expect(mutateConfig).toHaveBeenCalledTimes(1);
  });

  it("swallows a failed write", async () => {
    recordRemovedAccounts([REMOVED], "operator");
    const mutateConfig = vi.fn(async () => {
      throw new Error("lock timeout");
    });
    expect(await cleanAgentChainsOfAccountsNotInStore(new Set([LIVE]), { mutateConfig: mutateConfig as never })).toBe(
      0,
    );
  });
});
