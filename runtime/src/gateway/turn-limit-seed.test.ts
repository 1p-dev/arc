import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The one turn limit's first start writes the limit to config once; a restart
 * keeps whatever is there. The config transaction is doubled by one in-memory
 * file that runs the mutator the way `mutateConfigFile` does (nothingToWrite
 * first, then the mutator on a fresh copy), so what is asserted is what the
 * seed writes and when.
 */

type ConfigFile = { agents?: { defaults?: Record<string, unknown> } } & Record<string, unknown>;

const file = vi.hoisted(() => ({ config: {} as ConfigFile, writes: 0 }));

vi.mock("../config/mutate.js", () => {
  const SKIP_WRITE = Symbol("skip");
  return {
    SKIP_WRITE,
    mutateConfigFile: async (
      mutator: (config: ConfigFile) => unknown,
      opts: { nothingToWrite?: (config: ConfigFile) => boolean },
    ) => {
      if (opts.nothingToWrite?.(structuredClone(file.config))) {
        return SKIP_WRITE;
      }
      const draft = structuredClone(file.config);
      const outcome = await mutator(draft);
      if (outcome !== SKIP_WRITE) {
        file.config = draft;
        file.writes += 1;
      }
      return outcome;
    },
  };
});

const { seedTurnLimitOnFirstStart } = await import("./turn-limit-seed.js");

const GB = 1024 ** 3;
const log = { info: vi.fn(), warn: vi.fn() };

beforeEach(() => {
  file.config = {};
  file.writes = 0;
  log.info.mockReset();
  log.warn.mockReset();
});

describe("the one turn limit's first start", () => {
  it("writes the table's limit on a first start, and nothing on the restarts after it", async () => {
    expect(await seedTurnLimitOnFirstStart({ machine: { memoryBytes: 3 * GB, cores: 2 }, log })).toBe(12);
    expect(file.config.agents?.defaults?.maxConcurrentTurns).toBe(12);
    // A restart on a bigger machine keeps the value: it is never recomputed.
    expect(await seedTurnLimitOnFirstStart({ machine: { memoryBytes: 64 * GB, cores: 32 }, log })).toBeNull();
    expect(file.config.agents?.defaults?.maxConcurrentTurns).toBe(12);
    expect(file.writes).toBe(1);
  });

  it("keeps a value the operator or an agent set, whatever the machine", async () => {
    file.config = { agents: { defaults: { maxConcurrentTurns: 7 } } };
    expect(await seedTurnLimitOnFirstStart({ machine: { memoryBytes: 8 * GB, cores: 8 }, log })).toBeNull();
    expect(file.config.agents?.defaults?.maxConcurrentTurns).toBe(7);
    expect(file.writes).toBe(0);
  });

  it("gives an existing install the table's value, whatever its old widths (mai: 1000 and 1000 in config, 8 GiB, gets 32)", async () => {
    file.config = { agents: { defaults: { maxConcurrent: 1000, subagents: { maxConcurrent: 1000 } } } };
    expect(await seedTurnLimitOnFirstStart({ machine: { memoryBytes: 8 * GB, cores: 8 }, log })).toBe(32);
    // The lane widths stay in config, untouched: they are what "lanes" reads again.
    expect(file.config.agents?.defaults).toMatchObject({ maxConcurrent: 1000, subagents: { maxConcurrent: 1000 } });
  });

  it('writes nothing under "lanes", the off switch', async () => {
    file.config = { agents: { defaults: { turnLimitMode: "lanes" } } };
    expect(await seedTurnLimitOnFirstStart({ machine: { memoryBytes: 8 * GB, cores: 8 }, log })).toBeNull();
    expect(file.writes).toBe(0);
  });
});
