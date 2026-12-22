// The live retarget stores read 1p.json as config io does: a missing file is empty settings, and JSON5 (comments,
// trailing commas) parses, so neither blocks every removal check.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { liveRetargetStores } from "./stores.js";

let dir = "";
const previous: Record<string, string | undefined> = {};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "retarget-read-config-"));
  for (const key of ["PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_STATE_DIR"]) {
    previous[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = dir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(dir, "1p.json");
});

afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("liveRetargetStores().readConfig", () => {
  it("reads a missing 1p.json as empty settings", async () => {
    const config = await liveRetargetStores().readConfig();
    expect(config.auth).toBeUndefined();
  });

  it("reads a 1p.json with comments and trailing commas", async () => {
    fs.writeFileSync(
      path.join(dir, "1p.json"),
      '{\n  // the operator\'s note\n  "auth": { "order": { "anthropic": ["anthropic:work",], }, },\n}\n',
      "utf8",
    );
    const config = await liveRetargetStores().readConfig();
    expect((config.auth as { order: Record<string, string[]> }).order.anthropic).toEqual(["anthropic:work"]);
  });
});
