/**
 * #786, pinned at the wiring: the real gateway boot writes the host shell's
 * CLI credential when it runs under systemd, and leaves no file anywhere else
 * (a Kubernetes pod, a foreground run). The file's own rules are in
 * `cli-credential-file.test.ts`; this proves `server.impl.ts` calls them with
 * the auth it actually resolved.
 */

import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { captureEnv } from "../test-utils/env.js";
import { resolveCliGatewayCredentialPath } from "./cli-credential-file.js";
import { getFreePort, installGatewayTestHooks, startGatewayServer } from "./test-helpers.js";

installGatewayTestHooks();

const BOOT_TOKEN = "placeholder-boot-token"; // pragma: allowlist secret
const SYSTEMD_MARKERS = ["INVOCATION_ID", "JOURNAL_STREAM", "SYSTEMD_EXEC_PID", "PLAYER_ONE_SYSTEMD_UNIT"];

let envSnapshot: ReturnType<typeof captureEnv> | undefined;

beforeEach(() => {
  envSnapshot = captureEnv(SYSTEMD_MARKERS);
  for (const name of SYSTEMD_MARKERS) {
    delete process.env[name];
  }
  fs.rmSync(resolveCliGatewayCredentialPath(), { force: true });
});

afterEach(() => {
  fs.rmSync(resolveCliGatewayCredentialPath(), { force: true });
  envSnapshot?.restore();
  envSnapshot = undefined;
});

async function bootOnce(): Promise<void> {
  const server = await startGatewayServer(await getFreePort(), { auth: { mode: "token", token: BOOT_TOKEN } });
  await server.close({ reason: "cli credential wiring pin" });
}

describe("the gateway boot and the host CLI credential (#786)", () => {
  it(
    "under systemd, leaves the live token for the service user only",
    { timeout: scaleTestTimeout(120_000) },
    async () => {
      process.env.INVOCATION_ID = "0123456789abcdef";
      await bootOnce();
      const file = resolveCliGatewayCredentialPath();
      expect(fs.readFileSync(file, "utf8")).toBe(`${BOOT_TOKEN}\n`);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    },
  );

  it("outside systemd, writes nothing", { timeout: scaleTestTimeout(120_000) }, async () => {
    await bootOnce();
    expect(fs.existsSync(resolveCliGatewayCredentialPath())).toBe(false);
  });
});
