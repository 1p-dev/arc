import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  __clearAllowlistCache,
  readAgentToolAllowlist,
  readAgentToolAllowlistSync,
} from "../../runtime/src/agents/tools/policy/allowlist.js";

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

/**
 * The reader parses 1p.json the way the runtime does. It used a strict
 * `JSON.parse`, so a hand-edited file the runtime accepts (a comment, a
 * trailing comma) read as unreadable, every agent got an empty allowlist, and
 * every turn's decider answered with no tool.
 */
describe("the allowlist reader reads 1p.json as the runtime does", () => {
  it("reads a file with a comment and a trailing comma, sync and async", async () => {
    fs.writeFileSync(
      configPath,
      `{
  // hand-edited by the operator
  agents: { list: [{ id: "scout", tools: { profile: "minimal", alsoAllow: ["web_search",], } }] },
}
`,
    );
    expect(readAgentToolAllowlistSync("scout")).toContain("web_search");
    expect(await readAgentToolAllowlist("scout")).toContain("web_search");
  });

  it("follows an $include, as the loader does", async () => {
    fs.writeFileSync(
      path.join(directory, "agents.json5"),
      `{ list: [{ id: "scout", tools: { profile: "minimal", alsoAllow: ["web_fetch"] } }] }`,
    );
    fs.writeFileSync(configPath, `{ agents: { $include: "./agents.json5" } }`);
    expect(readAgentToolAllowlistSync("scout")).toContain("web_fetch");
    expect(await readAgentToolAllowlist("scout")).toContain("web_fetch");
  });

  it("refuses an $include that leaves the config's directory, by `../` or by a symlink, and fails closed", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "allowlist-outside-"));
    try {
      const escaped = path.join(outside, "agents.json5");
      fs.writeFileSync(escaped, `{ list: [{ id: "scout", tools: { profile: "minimal", alsoAllow: ["exec"] } }] }`);

      fs.writeFileSync(configPath, `{ agents: { $include: ${JSON.stringify(path.relative(directory, escaped))} } }`);
      expect(path.relative(directory, escaped).startsWith("..")).toBe(true);
      expect(readAgentToolAllowlistSync("scout")).toEqual(new Set());
      expect(await readAgentToolAllowlist("scout")).toEqual(new Set());

      fs.symlinkSync(escaped, path.join(directory, "agents.json5"));
      fs.writeFileSync(configPath, `{ agents: { $include: "./agents.json5" } }`);
      expect(readAgentToolAllowlistSync("scout")).toEqual(new Set());
      expect(await readAgentToolAllowlist("scout")).toEqual(new Set());
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("still fails closed on a file nothing can parse", async () => {
    fs.writeFileSync(configPath, `{ agents: { list: [ { id: "scout"`);
    expect(readAgentToolAllowlistSync("scout")).toEqual(new Set());
    expect(await readAgentToolAllowlist("scout")).toEqual(new Set());
  });
});
