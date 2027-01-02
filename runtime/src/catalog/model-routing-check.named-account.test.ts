import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel, installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { curatedRowsForProvider, listSupersededModels } from "./curated-models.js";
import { checkAndFixModelRouting } from "./model-routing-check.js";

const ANTHROPIC_FLAGSHIP = realCatalogue.recommended("anthropic").id;
const SCANNED = new Set(realCatalogue.providers().filter((provider) => curatedRowsForProvider(provider).length > 0));
const STALE = "retired-model";

function nonDefaultRow(provider: string) {
  return realCatalogue.where(
    `a non-default chat row on ${provider}`,
    (row) => row.provider === provider && row.recommended !== true && row.capabilities?.chat !== "unsupported",
  );
}

function sameTierSuperseded() {
  const entry = listSupersededModels().find(
    (candidate) =>
      SCANNED.has(candidate.provider) && candidate.successor !== realCatalogue.recommended(candidate.provider).id,
  );
  if (!entry) {
    throw new Error("no superseded id on a scanned provider moves to a same-tier row");
  }
  return entry;
}

interface CapturedLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  infos: string[];
  warns: string[];
}

function makeLogger(): CapturedLogger {
  const infos: string[] = [];
  const warns: string[] = [];
  return {
    info: (msg) => infos.push(msg),
    warn: (msg) => warns.push(msg),
    infos,
    warns,
  };
}

interface ModelListShape {
  primary?: string;
  fallbacks?: string[];
}

interface TestConfigShape {
  agents?: {
    defaults?: {
      model?: ModelListShape;
      modelPicks?: {
        fast?: string;
        cheap?: string;
      };
      models?: Record<string, { alias?: string; params?: Record<string, unknown> }>;
      heartbeat?: {
        model?: string;
      };
      subagents?: {
        model?: ModelListShape;
      };
    };
    list?: Array<{
      id: string;
      model?: ModelListShape;
      subagents?: {
        model?: string;
      };
    }>;
  };
  channels?: {
    modelByChannel?: Record<string, Record<string, string>>;
  };
  hooks?: {
    gmail?: {
      model?: string;
    };
  };
}

let tmpDir: string;
let configPath: string;
let previousConfigPath: string | undefined;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "model-routing-check-named-account-"));
  configPath = nodePath.join(tmpDir, "1p.json");
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
});

afterEach(() => {
  if (previousConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  }
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function writeConfig(value: unknown): void {
  nodeFs.writeFileSync(configPath, JSON.stringify(value, null, 2), "utf-8");
}

function readConfig(): TestConfigShape {
  return JSON.parse(nodeFs.readFileSync(configPath, "utf-8")) as TestConfigShape;
}

describe("checkAndFixModelRouting named account preservation", () => {
  it("keeps current non-default models naming an account across config slots and fallback arrays", async () => {
    const anthropicRow = nonDefaultRow("anthropic");
    const openaiRow = nonDefaultRow("openai");
    writeConfig({
      agents: {
        defaults: {
          model: {
            primary: `${anthropicRow.ref}@my-account`,
            fallbacks: [
              `${anthropicRow.ref}@anthropic:via:cliproxy:a1`,
              `${openaiRow.ref}@work[high,harness=claude]`,
              `${anthropicRow.ref}-20260630@my-account`,
            ],
          },
          modelPicks: {
            fast: `${anthropicRow.ref}@my-account[low]`,
          },
          heartbeat: { model: `${openaiRow.ref}@ops-account` },
          subagents: {
            model: {
              primary: `${anthropicRow.ref}@my-account`,
              fallbacks: [`${openaiRow.ref}@ops-account`],
            },
          },
        },
        list: [
          {
            id: "writer",
            model: {
              primary: `${anthropicRow.ref}@my-account[medium]`,
              fallbacks: [`${openaiRow.ref}@google-gemini-cli:user@example.invalid`], // pii-ok
            },
          },
        ],
      },
      channels: {
        modelByChannel: {
          telegram: { primary: `${anthropicRow.ref}@my-account` },
        },
      },
      hooks: {
        gmail: { model: `${anthropicRow.ref}@my-account` },
      },
    });
    const before = nodeFs.readFileSync(configPath, "utf-8");

    const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });

    expect(result.scanned).toBe(true);
    expect(result.edits).toEqual([]);
    expect(result.written).toBe(false);
    expect(nodeFs.readFileSync(configPath, "utf-8")).toBe(before);
  });

  it("moves superseded pins to their successor while keeping @account and chain [thinking,harness=]", async () => {
    const superseded = sameTierSuperseded();
    const oldRef = `${superseded.provider}/${superseded.id}`;
    const nextRef = `${superseded.provider}/${superseded.successor}`;
    writeConfig({
      agents: {
        defaults: {
          model: {
            primary: `${oldRef}@my-account[high]`,
            fallbacks: [
              nextRef,
              `${oldRef}@my-account`,
              `${oldRef}@other-account[low,harness=arc]`,
              `${nextRef}@dedup-account`,
              `${oldRef}@dedup-account`,
            ],
          },
          modelPicks: {
            fast: `${oldRef}@my-account[low]`,
          },
          heartbeat: { model: `${oldRef}@ops-account` },
        },
      },
      channels: {
        modelByChannel: {
          telegram: { primary: `${oldRef}@my-account` },
        },
      },
    });
    const logger = makeLogger();

    const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
    const cfg = readConfig();

    expect(result.written).toBe(true);
    expect(cfg.agents?.defaults?.model?.primary).toBe(`${nextRef}@my-account[high]`);
    expect(cfg.agents?.defaults?.model?.fallbacks).toEqual([
      nextRef,
      `${nextRef}@my-account`,
      `${nextRef}@other-account[low,harness=arc]`,
      `${nextRef}@dedup-account`,
    ]);
    expect(cfg.agents?.defaults?.modelPicks?.fast).toBe(`${nextRef}@my-account[low]`);
    expect(cfg.agents?.defaults?.heartbeat?.model).toBe(`${nextRef}@ops-account`);
    expect(cfg.channels?.modelByChannel?.telegram?.primary).toBe(`${nextRef}@my-account`);
    expect(logger.warns).toContain(
      `[model-routing] stale pin agents.defaults.model.primary: ${oldRef}@my-account[high] -> ${nextRef}@my-account[high] (superseded by ${superseded.successor})`,
    );
  });

  it("keeps named-account scalar slots on withdrawn models while dropping bare scalars and fallbacks", async () => {
    const withdrawn = realCatalogue.removed({ provider: "openai-codex" });
    writeConfig({
      agents: {
        defaults: {
          model: {
            primary: `anthropic/${STALE}@my-account[medium]`,
            fallbacks: [`anthropic/${ANTHROPIC_FLAGSHIP}@my-account`, `${withdrawn.ref}@my-account`],
          },
          heartbeat: { model: `${withdrawn.ref}@my-account` },
        },
        list: [
          {
            id: "pinned",
            model: { primary: `${withdrawn.ref}@my-account[high]` },
          },
        ],
      },
      channels: {
        modelByChannel: {
          telegram: { primary: `${withdrawn.ref}@my-account` },
        },
      },
      hooks: {
        gmail: { model: withdrawn.ref },
      },
    });

    const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
    const cfg = readConfig();

    expect(result.written).toBe(true);
    expect(cfg.agents?.defaults?.model?.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}@my-account[medium]`);
    expect(cfg.agents?.defaults?.model?.fallbacks).toEqual([`anthropic/${ANTHROPIC_FLAGSHIP}@my-account`]);
    // Scalar slots naming an account on a withdrawn model are never deleted (deleting falls back to system default).
    expect(cfg.agents?.defaults?.heartbeat?.model).toBe(`${withdrawn.ref}@my-account`);
    expect(cfg.agents?.list?.[0]?.model?.primary).toBe(`${withdrawn.ref}@my-account[high]`);
    expect(cfg.channels?.modelByChannel?.telegram?.primary).toBe(`${withdrawn.ref}@my-account`);
    // Bare withdrawn scalar slot (no named account) and withdrawn fallback entry are still dropped.
    expect(cfg.hooks?.gmail?.model).toBeUndefined();
    expect(result.edits.filter((edit) => edit.action === "drop" && edit.reason === "removed")).toHaveLength(2);
  });

  it("keeps @account on a versioned @YYYYMMDD superseded model id", async () => {
    const versioned = listSupersededModels().find((entry) => SCANNED.has(entry.provider) && /@\d{8}$/u.test(entry.id));
    expect(versioned).toBeDefined();
    if (!versioned) {
      return;
    }
    writeConfig({
      agents: {
        defaults: {
          model: {
            primary: `${versioned.provider}/${versioned.id}@my-vertex`,
            fallbacks: [`${versioned.provider}/${versioned.id}`],
          },
        },
      },
    });

    const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
    const cfg = readConfig();

    expect(result.written).toBe(true);
    expect(cfg.agents?.defaults?.model?.primary).toBe(`${versioned.provider}/${versioned.successor}@my-vertex`);
    expect(cfg.agents?.defaults?.model?.fallbacks).toEqual([`${versioned.provider}/${versioned.successor}`]);
  });

  it("reads a model's own @YYYYMMDD as its date, not an account, when a bracket follows it", async () => {
    const versioned = listSupersededModels().find((entry) => SCANNED.has(entry.provider) && /@\d{8}$/u.test(entry.id));
    if (!versioned) {
      throw new Error("no superseded id on a scanned provider ends in @YYYYMMDD");
    }
    const ref = `${versioned.provider}/${versioned.id}`;
    const flagship = realCatalogue.recommended(versioned.provider).ref;
    writeConfig({
      agents: {
        defaults: {
          model: { primary: `${ref}[1m][high]` },
          heartbeat: { model: `${ref}[high]` },
          subagents: { model: { primary: `${ref}@my-account[high]` } },
          modelPicks: { fast: `${ref}[high]` },
        },
        list: [{ id: "writer", model: { primary: `${ref}@my-account[1m][high]` } }],
      },
    });

    await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
    const agents = readConfig().agents;
    const defaults = agents?.defaults;

    expect(defaults?.model?.primary).toBe(flagship);
    expect(agents?.list?.[0]?.model?.primary).toBe(`${flagship}@my-account`);
    expect(defaults?.heartbeat?.model).toBe(flagship);
    expect(defaults?.subagents?.model?.primary).toBe(`${flagship}@my-account`);
    // A slot that reads the bracket keeps it, on the model's successor.
    expect(defaults?.modelPicks?.fast).toBe(`${versioned.provider}/${versioned.successor}[high]`);
  });

  it("replaces brackets that are not valid levels ([1m], [not-a-level]) instead of leaving them broken", async () => {
    const anthropicRow = nonDefaultRow("anthropic");
    writeConfig({
      agents: {
        defaults: {
          model: {
            primary: `${anthropicRow.ref}@my-account[not-a-level]`,
            fallbacks: [
              `${anthropicRow.ref}[1m]`,
              `${anthropicRow.ref}@my-account[1m]`,
              `${anthropicRow.ref}@my-account[high]`,
            ],
          },
          modelPicks: {
            fast: `${anthropicRow.ref}[1m]`,
            cheap: `${anthropicRow.ref}[not-a-level]`,
          },
        },
        list: [
          {
            id: "one-m",
            model: { primary: `${anthropicRow.ref}@my-account[1m]` },
          },
        ],
      },
    });
    const logger = makeLogger();

    const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
    const cfg = readConfig();

    expect(result.written).toBe(true);
    expect(cfg.agents?.defaults?.model?.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}@my-account`);
    expect(cfg.agents?.defaults?.model?.fallbacks).toEqual([`${anthropicRow.ref}@my-account[high]`]);
    expect(cfg.agents?.defaults?.modelPicks?.fast).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
    expect(cfg.agents?.defaults?.modelPicks?.cheap).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
    expect(cfg.agents?.list?.[0]?.model?.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}@my-account`);
    expect(logger.warns).toContain(
      `[model-routing] stale pin agents.defaults.model.primary: ${anthropicRow.ref}@my-account[not-a-level] -> anthropic/${ANTHROPIC_FLAGSHIP}@my-account (no longer a row; moved to the provider's recommended row)`,
    );
  });

  it("replaces [thinking,harness=] and [] brackets in non-chain slots whose readers never strip them", async () => {
    const anthropicRow = nonDefaultRow("anthropic");
    writeConfig({
      agents: {
        defaults: {
          model: {
            primary: `${anthropicRow.ref}@my-account[high,harness=claude]`,
            fallbacks: [`${anthropicRow.ref}@my-account[]`],
          },
          heartbeat: { model: `${anthropicRow.ref}[high]` },
          subagents: {
            model: {
              primary: `${anthropicRow.ref}@my-account[high,harness=claude]`,
              fallbacks: [`${anthropicRow.ref}[high]`, `${anthropicRow.ref}@my-account`],
            },
          },
        },
        list: [
          {
            id: "helper",
            subagents: { model: `${anthropicRow.ref}[]` },
          },
        ],
      },
      channels: {
        modelByChannel: {
          telegram: { primary: `${anthropicRow.ref}[high,harness=claude]` },
          slack: { primary: `${anthropicRow.ref}@my-account[]` },
        },
      },
      hooks: {
        gmail: { model: `${anthropicRow.ref}@my-account[medium]` },
      },
    });

    const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
    const cfg = readConfig();

    expect(result.written).toBe(true);
    // Chain-parsed slots keep valid chain brackets.
    expect(cfg.agents?.defaults?.model?.primary).toBe(`${anthropicRow.ref}@my-account[high,harness=claude]`);
    expect(cfg.agents?.defaults?.model?.fallbacks).toEqual([`${anthropicRow.ref}@my-account[]`]);
    // Non-chain slots replace bracketed pins with a clean working pin (preserving @account where named).
    expect(cfg.agents?.defaults?.heartbeat?.model).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
    expect(cfg.agents?.defaults?.subagents?.model?.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}@my-account`);
    expect(cfg.agents?.defaults?.subagents?.model?.fallbacks).toEqual([`${anthropicRow.ref}@my-account`]);
    expect(cfg.agents?.list?.[0]?.subagents?.model).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
    expect(cfg.channels?.modelByChannel?.telegram?.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
    expect(cfg.channels?.modelByChannel?.slack?.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}@my-account`);
    expect(cfg.hooks?.gmail?.model).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}@my-account`);
  });

  it("drops @account keys from agents.defaults.models, keeping bare keys and an uncurated provider's own", async () => {
    const superseded = sameTierSuperseded();
    const oldRef = `${superseded.provider}/${superseded.id}`;
    const nextRef = `${superseded.provider}/${superseded.successor}`;
    // Not the successor itself: the superseded key moves onto that one.
    const current = realCatalogue.where(
      "a current row that is not the successor",
      (row) => row.provider === superseded.provider && row.id !== superseded.successor,
    );
    writeConfig({
      agents: {
        defaults: {
          models: {
            [`${current.ref}@my-account`]: { alias: "bad-acct" },
            [`${oldRef}@my-account`]: { alias: "old-acct" },
            [current.ref]: { alias: "bare-current" },
            [oldRef]: { alias: "bare-old" },
            "custom-proxy/some-model@my-account": { alias: "mine" },
          },
        },
      },
    });

    const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
    const cfg = readConfig();

    expect(result.written).toBe(true);
    expect(cfg.agents?.defaults?.models).toEqual({
      [current.ref]: { alias: "bare-current" },
      [nextRef]: { alias: "bare-old" },
      "custom-proxy/some-model@my-account": { alias: "mine" },
    });
  });

  describe("spellings of a current row with a named account", () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
      restore = installFixtureCatalogue();
    });

    afterEach(() => {
      restore?.();
      restore = undefined;
    });

    it("preserves @account when canonicalizing spellings across slots and drops @account model-map keys", async () => {
      const { provider, id, ref, row } = fixtureModel("named-flagship");
      const spelling = row.otherIds?.[0] ?? "";
      expect(spelling).not.toBe("");
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: `${provider}/${spelling}@my-account[high]`,
              fallbacks: [`${provider}/${spelling}@my-account`, ref],
            },
            models: {
              [`${provider}/${spelling}@my-account`]: { alias: "spelled-acct" },
              [`${provider}/${spelling}`]: { alias: "spelled-bare" },
            },
          },
        },
        channels: {
          modelByChannel: {
            telegram: { primary: `${provider}/${spelling}@my-account` },
          },
        },
      });
      const logger = makeLogger();

      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      const cfg = readConfig();

      expect(result.written).toBe(true);
      expect(cfg.agents?.defaults?.model?.primary).toBe(`${ref}@my-account[high]`);
      expect(cfg.agents?.defaults?.model?.fallbacks).toEqual([`${ref}@my-account`, ref]);
      expect(cfg.channels?.modelByChannel?.telegram?.primary).toBe(`${ref}@my-account`);
      expect(cfg.agents?.defaults?.models).toEqual({
        [ref]: { alias: "spelled-bare" },
      });
      expect(logger.warns).toContain(
        `[model-routing] pin agents.defaults.model.primary: ${provider}/${spelling}@my-account[high] -> ${ref}@my-account[high] (${spelling} is ${id})`,
      );
    });
  });
});
