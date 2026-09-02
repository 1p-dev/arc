import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  VISUAL_BROWSER_OPENBOX_CONFIG_XML,
  visualBrowserOpenboxArgs,
  writeVisualBrowserOpenboxConfig,
} from "./visual-browser-openbox.js";

const ENTRYPOINT_PATH = fileURLToPath(
  new URL("../../scripts/sandbox-browser-entrypoint.sh", import.meta.url),
);

describe("visual browser openbox configuration", () => {
  it("maximises every window class, not just the one Chromium opens first", () => {
    // Chromium runs with --no-startup-window on both visual surfaces, so the
    // windows that matter are created later over CDP. A rule keyed to a
    // specific class, or a one-shot maximise at start-up, misses them (#672).
    expect(VISUAL_BROWSER_OPENBOX_CONFIG_XML).toContain('<application class="*">');
    expect(VISUAL_BROWSER_OPENBOX_CONFIG_XML).toContain("<maximized>yes</maximized>");
    expect(VISUAL_BROWSER_OPENBOX_CONFIG_XML).toContain(
      '<openbox_config xmlns="http://openbox.org/3.4/rc">',
    );
  });

  it("points openbox at the generated config instead of the caller's own home", () => {
    const args = visualBrowserOpenboxArgs("/tmp/session/openbox-rc.xml");
    expect(args).toEqual(["--sm-disable", "--config-file", "/tmp/session/openbox-rc.xml"]);
  });

  it("writes the config and overwrites an older one in place", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "openbox-config-"));
    try {
      const stale = path.join(directory, "openbox-rc.xml");
      fs.writeFileSync(stale, "<openbox_config/>\n");

      const first = writeVisualBrowserOpenboxConfig(directory);
      const second = writeVisualBrowserOpenboxConfig(directory);

      expect(first).toBe(stale);
      expect(second).toBe(first);
      expect(fs.readFileSync(first, "utf8")).toBe(VISUAL_BROWSER_OPENBOX_CONFIG_XML);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps the container entrypoint's rule byte-identical to this module's", () => {
    // The entrypoint is bash inside the sandbox-browser image and cannot import
    // the constant, so the copy is pinned here instead.
    const entrypoint = fs.readFileSync(ENTRYPOINT_PATH, "utf8");
    const start = entrypoint.indexOf("<<'OPENBOX_RC'\n");
    const end = entrypoint.indexOf("\nOPENBOX_RC\n", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const heredoc = `${entrypoint.slice(start + "<<'OPENBOX_RC'\n".length, end)}\n`;
    expect(heredoc).toBe(VISUAL_BROWSER_OPENBOX_CONFIG_XML);
  });
});

/**
 * Runs the real entrypoint against stub binaries. Chromium, TigerVNC, openbox
 * and friends only record their arguments, so the window-state step is
 * exercised end to end without an X server.
 */
function runEntrypointWithStubs(root: string): { callLog: string; home: string } {
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const callLog = path.join(root, "calls.log");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  // A restart keeps HOME and starts a fresh log, so each run is read on its own.
  fs.rmSync(callLog, { force: true });

  const stub = (name: string, body: string) => {
    const file = path.join(bin, name);
    fs.writeFileSync(
      file,
      `#!/usr/bin/env bash\nprintf '%s\\n' "${name} $*" >> "${callLog}"\n${body}\n`,
      { mode: 0o755 },
    );
  };

  // Long-lived services: stay up so the entrypoint's shutdown path has work.
  for (const name of ["chromium", "Xtigervnc", "openbox", "socat"]) {
    stub(name, "sleep 5");
  }
  // Readiness probes the entrypoint waits on.
  stub("xset", "exit 0");
  stub("curl", "exit 0");
  stub("wmctrl", 'if [[ "$1" == "-m" ]]; then echo "Name: Openbox"; exit 0; fi\nexit 1');
  stub("tigervncpasswd", "cat > /dev/null\nprintf 'stub-passwd'");
  // Exits at once so the entrypoint's trailing `wait -n` returns and the script
  // finishes instead of running for the test's whole timeout.
  stub("websockify", "exit 0");

  execFileSync("bash", [ENTRYPOINT_PATH], {
    timeout: 30_000,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: home,
      OPENCLAW_BROWSER_HOME: home,
      OPENCLAW_BROWSER_EXECUTABLE_PATH: path.join(bin, "chromium"),
      OPENCLAW_BROWSER_SCREEN_WIDTH: "1440",
      OPENCLAW_BROWSER_SCREEN_HEIGHT: "900",
      OPENCLAW_BROWSER_NOVNC_PASSWORD: "stub", // secret-scan-ok: test stub, never a real credential
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  return { callLog: fs.readFileSync(callLog, "utf8"), home };
}

describe.skipIf(process.platform !== "linux")("sandbox browser entrypoint window state", () => {
  let root = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "entrypoint-window-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("installs the maximise rule and starts openbox against it before Chromium", () => {
    const { callLog, home } = runEntrypointWithStubs(root);

    const configPath = path.join(home, ".config", "openbox", "rc.xml");
    expect(fs.readFileSync(configPath, "utf8")).toBe(VISUAL_BROWSER_OPENBOX_CONFIG_XML);

    const lines = callLog.trim().split("\n");
    const openboxLine = lines.find((line) => line.startsWith("openbox "));
    expect(openboxLine).toBe(`openbox --sm-disable --config-file ${configPath}`);

    // A window that maps before openbox owns the display is never managed, so
    // the window-manager check has to complete before Chromium is launched.
    const wmctrlIndex = lines.findIndex((line) => line === "wmctrl -m");
    const chromiumIndex = lines.findIndex((line) => line.startsWith("chromium "));
    expect(wmctrlIndex).toBeGreaterThan(-1);
    expect(chromiumIndex).toBeGreaterThan(wmctrlIndex);

    expect(lines[chromiumIndex]).toContain("--start-maximized");
    expect(lines[chromiumIndex]).toContain("--window-size=1440,900");
    expect(lines[chromiumIndex]).toContain("--no-startup-window");
  });

  it("is idempotent across a container restart", () => {
    const first = runEntrypointWithStubs(root);
    const configPath = path.join(first.home, ".config", "openbox", "rc.xml");
    fs.writeFileSync(configPath, "<openbox_config/>\n");

    const second = runEntrypointWithStubs(root);

    expect(fs.readFileSync(configPath, "utf8")).toBe(VISUAL_BROWSER_OPENBOX_CONFIG_XML);
    expect(second.callLog).toContain(`openbox --sm-disable --config-file ${configPath}`);
  });
});
