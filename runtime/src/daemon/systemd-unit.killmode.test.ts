import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  GATEWAY_SYSTEMD_KILL_MODE,
  GATEWAY_SYSTEMD_KILL_MODE_DROP_IN_NAME,
  buildSystemdUnit,
} from "./systemd-unit.js";

/**
 * A bare-metal gateway unit uses KillMode=mixed so systemd sends SIGTERM only
 * to the main process (letting supervised hosted apps outlive STOP_DRAIN_MS)
 * and still SIGKILLs every remaining cgroup child once MainPID exits or
 * TimeoutStopSec expires.
 */

const buildOnHostPath = fileURLToPath(new URL("../../../scripts/deploy/remote/build-on-host.sh", import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function extractEnsureGatewayKillMode(): string {
  const script = fs.readFileSync(buildOnHostPath, "utf8");
  const start = script.indexOf('GATEWAY_KILL_MODE="');
  if (start === -1) {
    throw new Error("GATEWAY_KILL_MODE not found in build-on-host.sh");
  }
  const fnStart = script.indexOf("ensure_gateway_kill_mode()", start);
  const fnEnd = script.indexOf("\n}\n", fnStart);
  if (fnStart === -1 || fnEnd === -1) {
    throw new Error("ensure_gateway_kill_mode() body not found in build-on-host.sh");
  }
  return script.slice(start, fnEnd + 3);
}

function runEnsureKillModeWithStub(params: {
  unitContent: string;
  existingDropIns?: Record<string, string>;
  externalKillModeOverride?: string;
}): {
  stdout: string;
  dropInDir: string;
  daemonReloadCount: number;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p1-killmode-test-"));
  tempDirs.push(root);
  const xdgConfig = path.join(root, "xdg");
  const dropInDir = path.join(xdgConfig, "systemd", "user", "player-one-gateway.service.d");
  const unitFile = path.join(xdgConfig, "systemd", "user", "player-one-gateway.service");
  fs.mkdirSync(path.dirname(unitFile), { recursive: true });
  fs.writeFileSync(unitFile, params.unitContent, "utf8");
  if (params.existingDropIns) {
    fs.mkdirSync(dropInDir, { recursive: true });
    for (const [name, content] of Object.entries(params.existingDropIns)) {
      fs.writeFileSync(path.join(dropInDir, name), content, "utf8");
    }
  }
  const reloadLog = path.join(root, "reloads.log");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeSystemctl = path.join(binDir, "systemctl");
  const overrideValue = params.externalKillModeOverride ?? "";
  fs.writeFileSync(
    fakeSystemctl,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "--user" ] && [ "\${2:-}" = "cat" ]; then
  cat "${unitFile}"
  if [ -d "${dropInDir}" ]; then
    for f in "${dropInDir}"/*.conf; do
      [ -f "$f" ] && cat "$f"
    done
  fi
  if [ -n "${overrideValue}" ]; then
    printf '[Service]\\nKillMode=%s\\n' "${overrideValue}"
  fi
  exit 0
fi
if [ "\${1:-}" = "--user" ] && [ "\${2:-}" = "daemon-reload" ]; then
  echo reload >> "${reloadLog}"
  exit 0
fi
if [ "\${1:-}" = "--user" ] && [ "\${2:-}" = "show" ]; then
  if [ -n "${overrideValue}" ]; then
    printf '%s\\n' "${overrideValue}"
    exit 0
  fi
  effective="$(
    {
      cat "${unitFile}"
      if [ -d "${dropInDir}" ]; then
        for f in "${dropInDir}"/*.conf; do
          [ -f "$f" ] && cat "$f"
        done
      fi
    } | awk -F= '/^[[:space:]]*KillMode[[:space:]]*=/{v=$2; gsub(/[[:space:]]/, "", v)} END{print v}'
  )"
  printf '%s\\n' "\${effective:-control-group}"
  exit 0
fi
exit 1
`,
    { mode: 0o755 },
  );
  const snippet = `${extractEnsureGatewayKillMode()}\nBUILD_ONLY=""\nensure_gateway_kill_mode\n`;
  const stdout = execFileSync("bash", ["-c", snippet], {
    env: {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: xdgConfig,
      PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    },
    encoding: "utf8",
  });
  const daemonReloadCount = fs.existsSync(reloadLog)
    ? fs.readFileSync(reloadLog, "utf8").trim().split(/\r?\n/).filter(Boolean).length
    : 0;
  return { stdout, dropInDir, daemonReloadCount };
}

describe("the gateway unit's KillMode", () => {
  it("renders KillMode=mixed in freshly generated units", () => {
    const unit = buildSystemdUnit({
      description: "Player One Gateway",
      programArguments: ["/usr/bin/node", "/opt/player-one/dist/index.js", "gateway", "--port", "18789"],
      environment: {},
    });
    expect(unit).toContain(`KillMode=${GATEWAY_SYSTEMD_KILL_MODE}`);
    expect(unit).not.toContain("KillMode=control-group");
  });

  it("pins build-on-host.sh GATEWAY_KILL_MODE, drop-in filename, and cutover placement to the generator", () => {
    const script = fs.readFileSync(buildOnHostPath, "utf8");
    expect(script).toMatch(new RegExp(`^GATEWAY_KILL_MODE="${GATEWAY_SYSTEMD_KILL_MODE}"$`, "m"));
    expect(script).toContain(`dropin_file="$dropin_dir/${GATEWAY_SYSTEMD_KILL_MODE_DROP_IN_NAME}"`);
    expect(script).toMatch(
      /^\s+ensure_gateway_memory_limit\n\s+ensure_gateway_malloc_env\n\s+ensure_gateway_kill_mode$/m,
    );
  });

  it("migrates an existing KillMode=control-group unit once and stays idempotent on repeat runs", () => {
    const first = runEnsureKillModeWithStub({
      unitContent: "[Service]\nExecStart=/usr/bin/node entry.js\nKillMode=control-group\n",
    });
    const dropInPath = path.join(first.dropInDir, "60-killmode-mixed.conf");
    expect(fs.existsSync(dropInPath)).toBe(true);
    expect(fs.readFileSync(dropInPath, "utf8")).toBe("[Service]\nKillMode=mixed\n");
    expect(first.daemonReloadCount).toBe(1);
    expect(first.stdout).toContain("applied KillMode=mixed");

    // Second run sees KillMode=mixed from the drop-in and does nothing.
    const second = runEnsureKillModeWithStub({
      unitContent: "[Service]\nExecStart=/usr/bin/node entry.js\nKillMode=control-group\n",
      existingDropIns: { "60-killmode-mixed.conf": "[Service]\nKillMode=mixed\n" },
    });
    expect(second.daemonReloadCount).toBe(0);
    expect(second.stdout).toContain("already KillMode=mixed");
  });

  it("respects an operator's explicit drop-in pinning KillMode=control-group", () => {
    const res = runEnsureKillModeWithStub({
      unitContent: "[Service]\nExecStart=/usr/bin/node entry.js\nKillMode=control-group\n",
      existingDropIns: { "99-operator-killmode.conf": "[Service]\nKillMode=control-group\n" },
    });
    expect(fs.existsSync(path.join(res.dropInDir, "60-killmode-mixed.conf"))).toBe(false);
    expect(res.daemonReloadCount).toBe(0);
    expect(res.stdout).toContain("drop-in already sets KillMode");
  });

  it("removes its drop-in and reports cleanly if a higher-priority drop-in outside the user dir still wins", () => {
    const res = runEnsureKillModeWithStub({
      unitContent: "[Service]\nExecStart=/usr/bin/node entry.js\nKillMode=control-group\n",
      externalKillModeOverride: "control-group",
    });
    expect(fs.existsSync(path.join(res.dropInDir, "60-killmode-mixed.conf"))).toBe(false);
    expect(res.stdout).toContain("left as it is: another drop-in sets KillMode=control-group");
    expect(res.stdout).not.toContain("applied KillMode=mixed");
  });
});
