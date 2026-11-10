import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { __clearAllowlistCache, readAgentToolAllowlistSync } from "../../runtime/src/agents/tools/policy/allowlist.js";

/**
 * The sync allowlist reader's config cache. The hook that classifies a failing
 * tool call runs synchronously on every tool result, and every turn's tools
 * phase reads it, so the reader parses the composed config at most once per
 * config change. Its key is `configSourceCacheKey` (1p.json's mtime and size,
 * the agents directory, the in-process write generation); an agent created on
 * a running gateway is pinned in fresh-sandbox-agent-live.test.ts.
 */

let directory: string;
let configPath: string;
let previousConfigPath: string | undefined;

function writePolicy(alsoAllow: string[], mtime?: Date): void {
  fs.writeFileSync(
    configPath,
    JSON.stringify({ agents: { list: [{ id: "scout", tools: { profile: "minimal", alsoAllow } }] } }),
  );
  if (mtime) fs.utimesSync(configPath, mtime, mtime);
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "allowlist-cache-"));
  configPath = path.join(directory, "1p.json");
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  __clearAllowlistCache();
});

afterEach(() => {
  if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
  else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  __clearAllowlistCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("readAgentToolAllowlistSync's config cache", () => {
  it("serves the cached set while the file's mtime and size are unchanged", () => {
    const stamp = new Date("2026-08-29T10:00:00Z");
    writePolicy(["web_search"], stamp);
    expect(readAgentToolAllowlistSync("scout")).toContain("web_search");

    writePolicy(["site_admin"], stamp);
    const cached = readAgentToolAllowlistSync("scout")!;
    expect(cached).toContain("web_search");
    expect(cached).not.toContain("site_admin");
  });

  it("re-reads when the mtime moves", () => {
    writePolicy(["web_search"], new Date("2026-08-29T10:00:00Z"));
    expect(readAgentToolAllowlistSync("scout")).toContain("web_search");

    writePolicy(["site_admin"], new Date("2026-08-29T10:00:01Z"));
    const fresh = readAgentToolAllowlistSync("scout")!;
    expect(fresh).toContain("site_admin");
    expect(fresh).not.toContain("web_search");
  });

  it("forgets on __clearAllowlistCache, and after a read failure", () => {
    const stamp = new Date("2026-08-29T10:00:00Z");
    writePolicy(["web_search"], stamp);
    expect(readAgentToolAllowlistSync("scout")).toContain("web_search");

    writePolicy(["site_admin"], stamp);
    __clearAllowlistCache();
    expect(readAgentToolAllowlistSync("scout")).toContain("site_admin");

    fs.rmSync(configPath);
    expect(readAgentToolAllowlistSync("scout")).toEqual(new Set());
    writePolicy(["web_fetch"], stamp);
    expect(readAgentToolAllowlistSync("scout")).toContain("web_fetch");
  });
});
