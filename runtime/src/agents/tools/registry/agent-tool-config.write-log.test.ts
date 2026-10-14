import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_STATE_DIR_ENV } from "../../../canon/env-names.js";

/**
 * Per-agent tool overrides are written to plugin-state.json, which the config
 * audit does not read, so until #109 an operator override could be set or
 * cleared with nothing said anywhere. The ruling for this release is a log
 * line, not an audit record: `[agent-tool-config] set|cleared <agentId>
 * (allow N, deny N)` at info, on every write.
 *
 * The subsystem name is half of that line -- the logger renders it as the
 * `[agent-tool-config]` prefix -- so it is pinned here beside the message.
 */

const logged = vi.hoisted(() => ({
  subsystems: [] as string[],
  info: vi.fn(),
}));

vi.mock("../../../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createSubsystemLogger: (subsystem: string) => {
    logged.subsystems.push(subsystem);
    return {
      subsystem,
      isEnabled: () => true,
      trace: vi.fn(),
      debug: vi.fn(),
      info: logged.info,
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      raw: vi.fn(),
      child: vi.fn(),
    };
  },
}));

import { deleteAgentToolConfig, loadToolConfigCache, setAgentToolConfig } from "./agent-tool-config.js";

let directory = "";
const previous: Record<string, string | undefined> = {};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tool-config-write-log-"));
  for (const name of [PLAYER_ONE_STATE_DIR_ENV.easy, PLAYER_ONE_STATE_DIR_ENV.legacy]) {
    previous[name] = process.env[name];
    delete process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = directory;
  loadToolConfigCache();
  logged.info.mockClear();
});

afterEach(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("a per-agent tool override write says so", () => {
  it("logs the subsystem the line is prefixed with", () => {
    expect(logged.subsystems).toContain("agent-tool-config");
  });

  it("names the agent and both override list sizes on a set", async () => {
    await setAgentToolConfig("ada", { group: "worker", alsoAllow: ["oc_read", "oc_write"], deny: ["oc_shell"] });

    expect(logged.info).toHaveBeenCalledTimes(1);
    expect(logged.info).toHaveBeenCalledWith("set ada (allow 2, deny 1)");
  });

  it("counts the lists as they are stored, deduplicated", async () => {
    await setAgentToolConfig("ada", { group: "worker", alsoAllow: ["oc_read", "oc_read"], deny: [] });

    expect(logged.info).toHaveBeenCalledWith("set ada (allow 1, deny 0)");
  });

  // Nothing written, nothing said: the line reports writes, not calls.
  it("says nothing when the stored entry already says this", async () => {
    await setAgentToolConfig("ada", { group: "worker", alsoAllow: ["oc_read"] });
    logged.info.mockClear();

    await setAgentToolConfig("ada", { group: "worker", alsoAllow: ["oc_read"] });

    expect(logged.info).not.toHaveBeenCalled();
  });

  it("reports what was removed on a clear", async () => {
    await setAgentToolConfig("ada", { group: "worker", alsoAllow: ["oc_read", "oc_write"], deny: ["oc_shell"] });
    logged.info.mockClear();

    await deleteAgentToolConfig("ada");

    expect(logged.info).toHaveBeenCalledTimes(1);
    expect(logged.info).toHaveBeenCalledWith("cleared ada (allow 2, deny 1)");
  });

  it("says nothing when there was no entry to clear", async () => {
    await deleteAgentToolConfig("nobody");

    expect(logged.info).not.toHaveBeenCalled();
  });
});
