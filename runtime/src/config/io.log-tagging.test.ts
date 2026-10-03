import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureVerboseLogs, type VerboseLogCapture } from "../../test/helpers/extensions/log-capture.js";
import { createConfigIO } from "./io.js";

// A config write's notices used to go to the raw console, so the gateway log
// carried them as untagged lines (`Config overwrite:`, `Config warnings:` with
// one untagged continuation line per warning, `agent-files:`), and a check that
// counts untagged lines had to allow for every config write in its window. With
// no logger injected, config io now reports through the `config/io` subsystem.

describe("config io's own logger", () => {
  let home = "";
  let capture: VerboseLogCapture;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "easy-config-log-"));
    capture = captureVerboseLogs();
  });

  afterEach(async () => {
    capture.restore();
    await fs.rm(home, { recursive: true, force: true });
  });

  function consoleLines(): string[] {
    return capture
      .text()
      .split("\n")
      .filter((line) => line.startsWith("["))
      .map((line) => {
        try {
          const call = JSON.parse(line) as unknown[];
          // The console line may be coloured; compare its text.
          // eslint-disable-next-line no-control-regex
          return typeof call[0] === "string" ? call[0].replace(/\u001b\[[0-9;]*m/g, "") : "";
        } catch {
          return "";
        }
      })
      .filter((line) => line.length > 0);
  }

  it("tags a write's notices [config/io], one line each", async () => {
    const configPath = path.join(home, ".openclaw", "openclaw.json");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    // An entry for a plugin that does not exist validates with a warning.
    await fs.writeFile(
      configPath,
      JSON.stringify({ gateway: { port: 18789 }, plugins: { entries: { "zz-missing-plugin": { enabled: true } } } }),
      "utf-8",
    );
    const io = createConfigIO({ env: {} as NodeJS.ProcessEnv, homedir: () => home });
    const read = await io.readConfigFileSnapshotForWrite();
    const next = structuredClone(read.snapshot.config);
    next.gateway = { ...next.gateway, port: 18790 };

    await io.writeConfigFile(next, read.writeOptions);

    const lines = consoleLines();
    const overwrite = lines.filter((line) => line.includes("Config overwrite:"));
    const warnings = lines.filter((line) => line.includes("Config warnings"));
    // Controls: both notices were written, so the checks below are about real lines.
    expect(overwrite).toHaveLength(1);
    expect(warnings.length).toBeGreaterThan(0);
    for (const line of [...overwrite, ...warnings]) {
      expect(line).toMatch(/^(?:\S+ )?\[config\/io\] Config /);
      expect(line).not.toContain("\n");
    }
    expect(overwrite[0]).toContain(`${configPath}.bak`);
    expect(warnings[0]).toContain("plugins.entries.zz-missing-plugin");
    // No config line reached the console untagged.
    expect(lines.filter((line) => /^(?:Config |agent-files: |- )/.test(line))).toEqual([]);
  });
});
