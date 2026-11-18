/**
 * `site_admin update_config` and a secret ref the file spells under a pre-rename
 * provider (issue #81, second fault).
 *
 * Every tool call is read through `prepareCheckedToolArguments` before the tool
 * sees it, which reads `{ source: "vault", provider: "easy" }` as `player-one`
 * (ruling 45). A write leaves a ref it did not change as the file spells it, so
 * the file kept `easy` where the request said `player-one`, and the read-back
 * reported `partial_write` for a ref nobody touched.
 *
 * Real tool, real config file and a real write over a temporary state dir. The
 * writer is wrapped only to make it lose something after it has written, for the
 * controls that a genuine loss is still reported.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureEnv } from "../../test-utils/env.js";
import { createSiteAdminTool } from "./site-admin.js";
import { prepareCheckedToolArguments } from "./tool-arguments.js";

const writer = vi.hoisted(() => ({ afterWrite: null as null | (() => void) }));

vi.mock("../../config/io.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/io.js")>();
  return {
    ...actual,
    writeConfigFile: async (...args: Parameters<typeof actual.writeConfigFile>) => {
      await actual.writeConfigFile(...args);
      writer.afterWrite?.();
    },
  };
});

const envKeys = [
  "HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_CONFIG_DIR",
  "PLAYER_ONE_AGENT_FILES",
];

const MAIN_TOKEN = "8a3f6c1e-5b7d-4e0a-9c42-1d6e7f8a9b0c"; // secret-scan-ok -- fixture vault item id, not a secret
const OTHER_TOKEN = "2c4e6a80-1357-4acf-8bd9-0f1e2d3c4b5a"; // secret-scan-ok -- fixture vault item id, not a secret
const NEW_GROUP = "-1001234567890";

let envSnapshot: ReturnType<typeof captureEnv>;
let root: string;
let configPath: string;

function legacyRef(id: string) {
  return { source: "vault", provider: "easy", id };
}

function startingConfig() {
  return {
    agents: { list: [{ id: "main", default: true, workspace: path.join(root, "ws-main") }] },
    channels: {
      telegram: {
        enabled: true,
        groups: { "*": { requireMention: false } },
        accounts: {
          main: { botToken: legacyRef(MAIN_TOKEN), groups: { "*": { requireMention: false } } }, // secret-scan-ok -- fixture ref
          other: { botToken: legacyRef(OTHER_TOKEN) }, // secret-scan-ok -- fixture ref
        },
      },
    },
  };
}

function persisted(): any {
  return JSON.parse(fs.readFileSync(configPath, "utf8"));
}

function json(result: unknown): Record<string, any> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}");
}

/** The issue's own steps: read `channels`, send the whole telegram map back with one group added. */
async function addGroupToTelegram(): Promise<Record<string, any>> {
  const tool = createSiteAdminTool();
  const read = json(await tool.execute("read", { action: "get_config", section: "channels" }));
  const telegram = structuredClone(read.value.telegram);
  // The read hands back what the file holds, so the caller echoes `easy`.
  expect(telegram.accounts.main.botToken.provider).toBe("easy");
  telegram.groups[NEW_GROUP] = { requireMention: false };
  telegram.accounts.main.groups[NEW_GROUP] = { requireMention: false };

  // As the runner hands the call over: refs under `easy` are read as `player-one`.
  const args = prepareCheckedToolArguments(tool, {
    action: "update_config",
    section: "channels",
    updates: { telegram },
    replace: true,
  });
  expect((args as any).updates.telegram.accounts.main.botToken.provider).toBe("player-one");
  return json(await tool.execute("write", args as Record<string, unknown>));
}

beforeEach(() => {
  envSnapshot = captureEnv(envKeys);
  for (const key of envKeys) {
    delete process.env[key];
  }
  writer.afterWrite = null;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "site-admin-legacy-ref-"));
  process.env.HOME = path.join(root, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  configPath = path.join(process.env.PLAYER_ONE_STATE_DIR, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  fs.writeFileSync(configPath, `${JSON.stringify(startingConfig(), null, 2)}\n`);
});

afterEach(() => {
  writer.afterWrite = null;
  envSnapshot.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("site_admin update_config: a ref under a pre-rename provider that the write did not change", () => {
  it("answers success, and leaves the refs in the file as they were spelled", async () => {
    const result = await addGroupToTelegram();

    expect(result.error).toBeUndefined();
    expect(result.updated).toEqual(["telegram"]);
    const file = persisted();
    expect(file.channels.telegram.groups[NEW_GROUP]).toEqual({ requireMention: false });
    expect(file.channels.telegram.accounts.main.groups[NEW_GROUP]).toEqual({ requireMention: false });
    // Stored text is never rewritten (ruling 45): the refs keep their old provider.
    expect(file.channels.telegram.accounts.main.botToken).toEqual(legacyRef(MAIN_TOKEN));
    expect(file.channels.telegram.accounts.other.botToken).toEqual(legacyRef(OTHER_TOKEN));
  });

  it("CONTROL: still reports a requested change the file did not keep, and only that", async () => {
    writer.afterWrite = () => {
      const file = persisted();
      delete file.channels.telegram.groups[NEW_GROUP];
      fs.writeFileSync(configPath, `${JSON.stringify(file, null, 2)}\n`);
    };

    const result = await addGroupToTelegram();

    expect(result.error).toBe("write_failed");
    expect(result.message).toMatch(/^partial_write: /);
    expect(result.message).toContain(`channels.telegram.groups.${NEW_GROUP}`);
    expect(result.message).not.toContain("botToken.provider");
  });

  it("CONTROL: still reports a ref whose id the file changed, though its provider differs only in spelling", async () => {
    writer.afterWrite = () => {
      const file = persisted();
      file.channels.telegram.accounts.main.botToken.id = "someone-elses-token";
      fs.writeFileSync(configPath, `${JSON.stringify(file, null, 2)}\n`);
    };

    const result = await addGroupToTelegram();

    expect(result.error).toBe("write_failed");
    expect(result.message).toMatch(/^partial_write: /);
    expect(result.message).toContain("channels.telegram.accounts.main.botToken.id");
    expect(result.message).not.toContain("botToken.provider");
  });
});
