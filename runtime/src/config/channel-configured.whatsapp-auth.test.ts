import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isChannelConfigured } from "./channel-configured.js";
import type { PlayerOneConfig } from "./config.js";

/**
 * WhatsApp is "configured" when a linked device left creds on disk, even with nothing in
 * `channels.whatsapp`. Core answers this while the WhatsApp plugin is disabled and
 * unloaded -- `isChannelConfigured` decides whether to load the plugin, and onboarding
 * reports "configured (plugin disabled)" -- so the probe is registered into core rather
 * than imported from the extension. These cases pin the on-disk contract: losing them
 * would strand a logged-in customer with WhatsApp reported as not configured.
 */
describe("isChannelConfigured(whatsapp) credential presence", () => {
  let oauthDir: string;
  let previousOAuthDir: string | undefined;

  const emptyConfig = {} as PlayerOneConfig;

  function writeCreds(dir: string, contents = '{"me":{"id":"1"}}'): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "creds.json"), contents);
  }

  beforeEach(() => {
    oauthDir = mkdtempSync(path.join(tmpdir(), "wa-auth-"));
    previousOAuthDir = process.env.PLAYER_ONE_OAUTH_DIR;
    process.env.PLAYER_ONE_OAUTH_DIR = oauthDir;
  });

  afterEach(() => {
    if (previousOAuthDir === undefined) {
      delete process.env.PLAYER_ONE_OAUTH_DIR;
    } else {
      process.env.PLAYER_ONE_OAUTH_DIR = previousOAuthDir;
    }
    rmSync(oauthDir, { recursive: true, force: true });
  });

  it("is not configured with no config and no credentials", () => {
    expect(isChannelConfigured(emptyConfig, "whatsapp")).toBe(false);
  });

  it("is configured from default-account credentials alone", () => {
    writeCreds(path.join(oauthDir, "whatsapp", "default"));
    expect(isChannelConfigured(emptyConfig, "whatsapp")).toBe(true);
  });

  it("is configured from legacy credentials in the oauth root", () => {
    writeCreds(oauthDir);
    expect(isChannelConfigured(emptyConfig, "whatsapp")).toBe(true);
  });

  it("is configured from an account dir config never mentions", () => {
    writeCreds(path.join(oauthDir, "whatsapp", "work"));
    expect(isChannelConfigured(emptyConfig, "whatsapp")).toBe(true);
  });

  it("honours a per-account authDir override", () => {
    const custom = path.join(oauthDir, "elsewhere", "wa");
    writeCreds(custom);
    const cfg = {
      channels: { whatsapp: { accounts: { work: { authDir: custom } } } },
    } as unknown as PlayerOneConfig;
    expect(isChannelConfigured(cfg, "whatsapp")).toBe(true);
  });

  it("ignores a torn creds write", () => {
    // A zero/one-byte creds.json is a failed write, not a login.
    writeCreds(path.join(oauthDir, "whatsapp", "default"), "");
    expect(isChannelConfigured(emptyConfig, "whatsapp")).toBe(false);
  });

  it("still falls back to meaningful config when no credentials exist", () => {
    const cfg = {
      channels: { whatsapp: { enabled: true, defaultTo: "1234" } },
    } as unknown as PlayerOneConfig;
    expect(isChannelConfigured(cfg, "whatsapp")).toBe(true);
  });
});
