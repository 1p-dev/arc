/**
 * Agents' model settings cleaned of a removed account's `@profile` entries at boot (Use in Arc, T-1206): the shape the
 * virtual-account migration writes (`upstream/model@<router account>` in an agent's fallbacks), through the config's
 * locked writer, and nothing written when nothing is dead.
 */
import { describe, expect, it, vi } from "vitest";
import { SKIP_WRITE } from "../../config/mutate.js";
import {
  cleanAgentChainsInConfig,
  cleanAgentChainsOfAccountsNotInStore,
  configNamesRemovedAccounts,
} from "./removed-account-agent-chains.js";

const REMOVED = "vendor-off:via:cliproxy:a2";
const LIVE = "anthropic:via:cliproxy:a1";
const gone = (profileId: string) => profileId === REMOVED;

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
  it("removes dead entries, lets the next model move up, and leaves every other setting alone", () => {
    const held = config();
    expect(cleanAgentChainsInConfig(held, gone)).toBe(4);
    const agents = held.agents as {
      defaults: Record<string, unknown>;
      list: Array<Record<string, unknown>>;
    };
    expect(agents.defaults.model).toEqual({ primary: "anthropic/claude-opus-5-5", fallbacks: ["openai/gpt-6"] });
    expect(agents.defaults.subagents).toEqual({});
    expect(agents.list[0]?.model).toEqual({ primary: `anthropic/claude-opus-5-5@${LIVE}` });
    // Nothing left: the agent takes routing's own answer, never a substitute.
    expect("model" in (agents.list[1] ?? {})).toBe(false);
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
  it("writes through the config writer, with its unlocked nothing-to-write check", async () => {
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
    const changed = await cleanAgentChainsOfAccountsNotInStore(new Set([LIVE, "anthropic:default"]), {
      mutateConfig: mutateConfig as never,
    });
    expect(changed).toBe(4);
    expect(written).toHaveLength(1);
    expect(JSON.stringify(written[0]?.agents)).not.toContain(REMOVED);
  });

  it("takes no lock and writes nothing when nothing is dead, or when the store holds no accounts", async () => {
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
    const mutateConfig = vi.fn(async () => {
      throw new Error("lock timeout");
    });
    expect(await cleanAgentChainsOfAccountsNotInStore(new Set([LIVE]), { mutateConfig: mutateConfig as never })).toBe(
      0,
    );
  });
});
