import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildOpenClawChromeLaunchArgs } from "./chrome.js";

describe("browser chrome launch args", () => {
  it("does not force an about:blank tab at startup", () => {
    const args = buildOpenClawChromeLaunchArgs({
      resolved: {
        enabled: true,
        idleFailsafe: { enabled: true, idleMs: 6 * 60 * 60 * 1000 },
        controlPort: 18791,
        cdpProtocol: "http",
        cdpHost: "127.0.0.1",
        cdpIsLoopback: true,
        cdpPortRangeStart: 18800,
        cdpPortRangeEnd: 18810,
        evaluateEnabled: false,
        remoteCdpTimeoutMs: 1500,
        remoteCdpHandshakeTimeoutMs: 3000,
        extraArgs: [],
        color: "#FF4500",
        headless: false,
        noSandbox: false,
        attachOnly: false,
        ssrfPolicy: { allowPrivateNetwork: true },
        defaultProfile: "openclaw",
        profiles: {
          openclaw: { cdpPort: 18800, color: "#FF4500" },
        },
      },
      profile: {
        name: "openclaw",
        cdpUrl: "http://127.0.0.1:18800",
        cdpPort: 18800,
        cdpHost: "127.0.0.1",
        cdpIsLoopback: true,
        color: "#FF4500",
        driver: "openclaw",
        attachOnly: false,
      },
      userDataDir: "/tmp/openclaw-test-user-data",
    });

    expect(args).not.toContain("about:blank");
    expect(args).toContain("--remote-debugging-port=18800");
    expect(args).toContain("--user-data-dir=/tmp/openclaw-test-user-data");
    expect(args).toContain("--disable-infobars");
    expect(args).not.toContain("--keep-alive-for-test");
    expect(args).not.toContain("--no-startup-window");
  });

  it("suppresses the Chrome for Testing info bar in the Docker launch path", () => {
    const entrypoint = fs.readFileSync(
      fileURLToPath(new URL("../../scripts/sandbox-browser-entrypoint.sh", import.meta.url)),
      "utf8",
    );

    expect(entrypoint).toContain('"--disable-infobars"');
  });

  it("keeps headed Docker Chromium remotely controllable with zero windows", () => {
    const entrypoint = fs.readFileSync(
      fileURLToPath(new URL("../../scripts/sandbox-browser-entrypoint.sh", import.meta.url)),
      "utf8",
    );
    const headedArgsStart = entrypoint.indexOf("else\n  CHROME_ARGS=(");
    const headedArgsEnd = entrypoint.indexOf("\n  )", headedArgsStart);

    expect(entrypoint.slice(headedArgsStart, headedArgsEnd)).toContain('"--no-startup-window"');
    expect(entrypoint.slice(headedArgsStart, headedArgsEnd)).not.toContain(
      '"--keep-alive-for-test"',
    );
    expect(entrypoint).toContain(
      'if [[ "${HEADLESS}" == "1" ]]; then\n  "${BROWSER_EXECUTABLE}" "${CHROME_ARGS[@]}" -- "${START_URL}" &',
    );
    expect(entrypoint).toContain(
      'else\n  "${BROWSER_EXECUTABLE}" "${CHROME_ARGS[@]}" &\nfi\nCHROME_PID="$!"',
    );
  });
});
