import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mutateConfigFile } from "easy/plugin-sdk/easy-config";
import {
  DEV_FAKE_MODELS,
  DEV_FAKE_PROVIDER_ID,
  buildProviderEntry,
  devFakeAgentId,
} from "../../plugin/src/dev-fake-provider/catalog.js";
import { reconcileDevFakeConfig } from "../../plugin/src/dev-fake-provider/index.js";

/**
 * A second boot with dev-fake ENABLED leaves openclaw.json alone.
 *
 * Handed over by chunk 13 (2026-08-29): `writer=dev-fake-provider-reconcile`
 * was the only `Config overwrite:` line on every mai boot for three deploys.
 * `boot-config-not-rewritten.test.ts` covers this writer only with the flag
 * OFF, which is true of that fixture and was false of mai.
 *
 * What the cases below establish, in order:
 *
 *  1. On a fresh install the reconcile converges after one boot -- in both
 *     agent-files modes, so the per-agent file layer round-trips the entries
 *     it writes. The hand-in's first hypothesis (schema defaults applied on
 *     write are keys `buildProviderEntry()` lacks) is therefore wrong: the
 *     write path deliberately does not apply runtime defaults
 *     (`easyclaw/src/config/io.ts`, "Do NOT apply runtime defaults when
 *     writing"), and the provider block comes back off disk deep-equal to
 *     `buildProviderEntry()`.
 *  2. The hand-in's second hypothesis is right and is the one fixed: the gate
 *     was `JSON.stringify(fromDisk) !== JSON.stringify(freshLiteral)`, which
 *     answers "changed" for a block that is already exactly right but whose
 *     keys reached the file in another order. Any write that passes the whole
 *     config through the zod schema (config.set / config.apply, i.e. the
 *     Settings UI) emits schema order rather than ours, so one such write puts
 *     an install into the rewrite-for-ever state. That case is `[key order]`
 *     below and it fails without the canonical compare.
 *  3. A real difference still writes -- otherwise the fix would be "never
 *     reconcile", which is worse than the defect.
 */

const FIXED_MTIME = new Date("2026-01-01T00:00:00.000Z");

const FIXTURE = {
  models: {
    providers: {
      anthropic: {
        baseUrl: "https://api.anthropic.com",
        api: "anthropic-messages",
        models: [
          {
            id: "claude-opus-4-8",
            name: "Claude Opus 4.8",
            api: "anthropic-messages",
            contextWindow: 200_000,
          },
        ],
      },
    },
  },
};

let tmpDir: string;
let stateDir: string;
let configPath: string;
const savedEnv = new Map<string, string | undefined>();

function makeLogger() {
  const lines: string[] = [];
  return { lines, info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
}

function snapshot() {
  return {
    bytes: fs.readFileSync(configPath, "utf-8"),
    mtimeMs: fs.statSync(configPath).mtimeMs,
  };
}

function writeFixture() {
  fs.writeFileSync(configPath, `${JSON.stringify(FIXTURE, null, 2)}\n`, "utf-8");
  fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dev-fake-idempotency-"));
  stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  configPath = path.join(stateDir, "openclaw.json");
  for (const key of [
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_AGENT_FILES",
    "EASY_DEV_FAKE_PROVIDER",
    "HOME",
    "USERPROFILE",
  ]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  process.env.EASY_DEV_FAKE_PROVIDER = "1";
  writeFixture();
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function bootOnce() {
  const logger = makeLogger();
  await reconcileDevFakeConfig(true, logger);
  return logger;
}

describe("dev-fake reconcile boot idempotency", () => {
  for (const mode of ["off", "only"] as const) {
    it(`[agent-files=${mode}] second boot leaves openclaw.json unchanged`, async () => {
      process.env.OPENCLAW_AGENT_FILES = mode;

      const first = await bootOnce();
      expect(first.lines.join("\n")).toContain("[dev-fake] registered provider");
      const afterFirst = snapshot();
      const parsed = JSON.parse(afterFirst.bytes);
      expect(parsed.models.providers[DEV_FAKE_PROVIDER_ID]).toEqual(buildProviderEntry());

      fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
      const before = snapshot();

      const second = await bootOnce();
      const after = snapshot();

      if (after.bytes !== before.bytes) {
        // DIAGNOSTIC: which key moved.
        const a = JSON.parse(before.bytes);
        const b = JSON.parse(after.bytes);
        const diffs: string[] = [];
        const walk = (l: unknown, r: unknown, at: string) => {
          if (JSON.stringify(l) === JSON.stringify(r)) return;
          if (
            typeof l === "object" &&
            l !== null &&
            typeof r === "object" &&
            r !== null &&
            !Array.isArray(l) &&
            !Array.isArray(r)
          ) {
            const keys = new Set([...Object.keys(l), ...Object.keys(r)]);
            for (const k of keys)
              walk((l as Record<string, unknown>)[k], (r as Record<string, unknown>)[k], `${at}.${k}`);
            const lk = Object.keys(l).join(",");
            const rk = Object.keys(r).join(",");
            if (lk !== rk) diffs.push(`${at} KEY ORDER: ${lk} => ${rk}`);
            return;
          }
          diffs.push(`${at}: ${JSON.stringify(l)} => ${JSON.stringify(r)}`);
        };
        walk(a, b, "$");
        throw new Error(
          `second boot rewrote the config (${second.lines.join(" | ")})\n` + diffs.join("\n"),
        );
      }
      expect(after.mtimeMs).toBe(before.mtimeMs);
      expect(second.lines).toEqual([]);
    });
  }

  it("[key order] a provider block whose keys are in another order is not rewritten", async () => {
    // The exact shape a `config.set` / `config.apply` write leaves behind: the
    // zod schema emits its own key order, so the block is content-identical to
    // `buildProviderEntry()` and stringifies differently. Before the canonical
    // compare this rewrote openclaw.json on every boot for ever.
    process.env.OPENCLAW_AGENT_FILES = "off";
    await bootOnce();

    const reordered = JSON.parse(snapshot().bytes);
    const entry = reordered.models.providers[DEV_FAKE_PROVIDER_ID] as Record<string, unknown>;
    reordered.models.providers[DEV_FAKE_PROVIDER_ID] = Object.fromEntries(
      Object.keys(entry)
        .sort()
        .map((k) => [k, entry[k]]),
    );
    expect(Object.keys(reordered.models.providers[DEV_FAKE_PROVIDER_ID]).join(",")).not.toBe(
      Object.keys(buildProviderEntry()).join(","),
    );
    fs.writeFileSync(configPath, `${JSON.stringify(reordered, null, 2)}\n`, "utf-8");
    fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
    const before = snapshot();

    const logger = await bootOnce();
    const after = snapshot();
    expect(after.bytes, logger.lines.join(" | ")).toBe(before.bytes);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    // And the operator's key order survives: nothing "repaired" it back.
    expect(Object.keys(JSON.parse(after.bytes).models.providers[DEV_FAKE_PROVIDER_ID])).toEqual(
      Object.keys(buildProviderEntry()).sort(),
    );
  });

  it("[real difference] a stale provider block IS rewritten, and the log names the path", async () => {
    // The counterweight to the case above: an order-insensitive gate must not
    // become "never reconcile". A block whose CONTENT is stale still writes,
    // and the `Config overwrite:` companion line says which key moved -- the
    // instrument three rounds of attribution-by-adjacency lacked.
    process.env.OPENCLAW_AGENT_FILES = "off";
    await bootOnce();

    const stale = JSON.parse(snapshot().bytes);
    stale.models.providers[DEV_FAKE_PROVIDER_ID].baseUrl = "http://127.0.0.1:1/v1";
    fs.writeFileSync(configPath, `${JSON.stringify(stale, null, 2)}\n`, "utf-8");
    const before = snapshot();

    const logger = await bootOnce();
    const after = snapshot();
    expect(after.bytes).not.toBe(before.bytes);
    expect(JSON.parse(after.bytes).models.providers[DEV_FAKE_PROVIDER_ID].baseUrl).toBe(
      buildProviderEntry().baseUrl,
    );
    expect(logger.lines.join("\n")).toContain(
      `changed: $.models.providers.${DEV_FAKE_PROVIDER_ID}.baseUrl`,
    );
  });

  it("[flag off] removes the provider and the agents, then converges", async () => {
    process.env.OPENCLAW_AGENT_FILES = "off";
    await bootOnce();

    const off = makeLogger();
    await reconcileDevFakeConfig(false, off);
    const parsed = JSON.parse(snapshot().bytes);
    expect(parsed.models.providers[DEV_FAKE_PROVIDER_ID]).toBeUndefined();
    expect((parsed.agents?.list ?? []).map((a: { id: string }) => a.id)).toEqual([]);

    fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
    const before = snapshot();
    const again = makeLogger();
    await reconcileDevFakeConfig(false, again);
    const after = snapshot();
    expect(after.bytes).toBe(before.bytes);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(again.lines).toEqual([]);
  });

  it("[flag off, nothing to remove] scaffolds nothing into a config that has no agents block", async () => {
    // The trap in the fix: `applyDevFakeMutations` creates empty
    // `models.providers` / `agents.list` containers before it decides
    // anything, so a gate that only compared the config before and after the
    // call would write `agents: { list: [] }` into every install that has no
    // agents block -- which is the whole fleet, on a path that runs with the
    // flag OFF. Caught by `boot-config-not-rewritten.test.ts` on the first
    // run of the fix; pinned here beside the reason.
    process.env.OPENCLAW_AGENT_FILES = "off";
    const before = snapshot();
    expect(JSON.parse(before.bytes).agents).toBeUndefined();

    const logger = makeLogger();
    await reconcileDevFakeConfig(false, logger);
    const after = snapshot();
    expect(after.bytes, logger.lines.join(" | ")).toBe(before.bytes);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("CONTROL: the same comparison notices a write of one key", async () => {
    process.env.OPENCLAW_AGENT_FILES = "off";
    const before = snapshot();
    await mutateConfigFile((config: Record<string, any>) => {
      (config.models as { providers: Record<string, unknown> }).providers.probe = {
        baseUrl: "https://probe.test/v1",
        api: "openai-completions",
        models: [],
      };
      return true;
    });
    const after = snapshot();
    expect(after.bytes).not.toBe(before.bytes);
    expect(after.mtimeMs).not.toBe(before.mtimeMs);
  });

  it("provisions one agent per fake model", async () => {
    process.env.OPENCLAW_AGENT_FILES = "off";
    await bootOnce();
    const parsed = JSON.parse(snapshot().bytes);
    const ids = (parsed.agents?.list ?? []).map((a: { id: string }) => a.id);
    expect(ids).toEqual(DEV_FAKE_MODELS.map(devFakeAgentId));
  });
});
