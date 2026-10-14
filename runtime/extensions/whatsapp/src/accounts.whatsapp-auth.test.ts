import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureEnv, withEnv } from "../../../test/helpers/extensions/env.js";
import { hasAnyWhatsAppAuth, listWhatsAppAuthDirs } from "./accounts.js";

describe("hasAnyWhatsAppAuth", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;
  let tempOauthDir: string | undefined;

  const writeCreds = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "creds.json"), JSON.stringify({ me: {} }));
  };

  beforeEach(() => {
    envSnapshot = captureEnv(["PLAYER_ONE_OAUTH_DIR"]);
    tempOauthDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-oauth-"));
    process.env.PLAYER_ONE_OAUTH_DIR = tempOauthDir;
  });

  afterEach(() => {
    envSnapshot.restore();
    if (tempOauthDir) {
      fs.rmSync(tempOauthDir, { recursive: true, force: true });
      tempOauthDir = undefined;
    }
  });

  it("returns false when no auth exists", () => {
    expect(hasAnyWhatsAppAuth({})).toBe(false);
  });

  it("returns true when legacy auth exists", () => {
    fs.writeFileSync(path.join(tempOauthDir ?? "", "creds.json"), JSON.stringify({ me: {} }));
    expect(hasAnyWhatsAppAuth({})).toBe(true);
  });

  it("returns true when non-default auth exists", () => {
    writeCreds(path.join(tempOauthDir ?? "", "whatsapp", "work"));
    expect(hasAnyWhatsAppAuth({})).toBe(true);
  });

  it("includes authDir overrides", () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-wa-auth-"));
    try {
      writeCreds(customDir);
      const cfg = {
        channels: { whatsapp: { accounts: { work: { authDir: customDir } } } },
      };

      expect(listWhatsAppAuthDirs(cfg)).toContain(customDir);
      expect(hasAnyWhatsAppAuth(cfg)).toBe(true);
    } finally {
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });
});

/**
 * The question the override cases cannot answer: a real install stores its
 * WhatsApp creds under the state dir, with no `PLAYER_ONE_OAUTH_DIR` set anywhere.
 * `resolveOAuthDir` falls back to `<stateDir>/credentials`, and the state dir
 * comes from the canon resolver, so these fixtures are shaped like a tenant
 * and the resolver picks the directory each one actually has: the existing
 * install keeps its `.openclaw` tree, a fresh one is born on `.easy`. If
 * either were missed, every WhatsApp install on that shape would be asked to
 * re-link.
 */
describe("hasAnyWhatsAppAuth without an oauth-dir override", () => {
  let tempHome: string | undefined;

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-wa-home-"));
  });

  afterEach(() => {
    if (tempHome) {
      fs.rmSync(tempHome, { recursive: true, force: true });
      tempHome = undefined;
    }
  });

  function seedCreds(stateDirName: string): void {
    const dir = path.join(tempHome ?? "", stateDirName, "credentials", "whatsapp", "default");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "creds.json"), JSON.stringify({ me: {} }));
  }

  it("finds the creds of an existing install, which keeps the old state-dir name", () => {
    seedCreds(".1p");

    const found = withEnv(
      {
        HOME: tempHome,
        USERPROFILE: tempHome,
        PLAYER_ONE_OAUTH_DIR: undefined,
        PLAYER_ONE_STATE_DIR: undefined,
        PLAYER_ONE_HOME: undefined,
      },
      () => hasAnyWhatsAppAuth({}),
    );

    expect(found).toBe(true);
  });

  it("finds the creds of a fresh install, which is born on the Player One state-dir name", () => {
    seedCreds(".1p");

    const found = withEnv(
      {
        HOME: tempHome,
        USERPROFILE: tempHome,
        PLAYER_ONE_OAUTH_DIR: undefined,
        PLAYER_ONE_STATE_DIR: undefined,
        PLAYER_ONE_HOME: undefined,
        // The fast-path short-circuit answers the canonical old name without
        // looking at the disk, which is exactly the branch a fresh install
        // does not take.
        PLAYER_ONE_TEST_FAST: undefined,
      },
      () => hasAnyWhatsAppAuth({}),
    );

    expect(found).toBe(true);
  });
});
