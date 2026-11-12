import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEVICE_CODE_MAX_ATTEMPTS,
  DEVICE_CODE_MINTS,
  DEVICE_CODE_PLATFORMS,
  DEVICE_CODE_TTL_MS,
  deriveCodeChallenge,
  issueDeviceCode,
  redeemDeviceCode,
  type DeviceCodeRecord,
} from "./device-code.js";

const VERIFIER = "sidekick-verifier-that-is-long-enough-for-pkce-1";

let baseDir: string;
let clock = 0;
const now = () => clock;

function issue(overrides: Partial<Parameters<typeof issueDeviceCode>[0]> = {}) {
  return issueDeviceCode({
    baseDir,
    now,
    userId: "seed-user",
    state: "state-nonce-value",
    challenge: deriveCodeChallenge(VERIFIER),
    redirectUri: "http://127.0.0.1:53125/callback",
    deviceName: "Frank's PC",
    platform: "windows",
    ...overrides,
  });
}

function storedRecords(): DeviceCodeRecord[] {
  const file = path.join(baseDir, "devices", "device-codes.json");
  return Object.values(JSON.parse(readFileSync(file, "utf8")) as Record<string, DeviceCodeRecord>);
}

beforeEach(() => {
  baseDir = mkdtempSync(path.join(tmpdir(), "player-one-device-code-"));
  clock = 1_700_000_000_000;
});

afterEach(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

describe("device sign-in codes", () => {
  it("stores the approval it was issued for and redeems it exactly once", async () => {
    const issued = await issue();
    expect(issued.code).toHaveLength(43);

    const [stored] = storedRecords();
    expect(stored).toMatchObject({
      userId: "seed-user",
      state: "state-nonce-value",
      challenge: deriveCodeChallenge(VERIFIER),
      redirectUri: "http://127.0.0.1:53125/callback",
      deviceName: "Frank's PC",
      platform: "windows",
      attempts: 0,
    });
    expect(stored.createdAt).toBe(new Date(clock).toISOString());

    const redeemed = await redeemDeviceCode({ baseDir, now, code: issued.code, codeVerifier: VERIFIER });
    expect(redeemed).toEqual({ ok: true, record: expect.objectContaining({ userId: "seed-user" }) });
    expect(storedRecords()).toEqual([]);

    const replay = await redeemDeviceCode({ baseDir, now, code: issued.code, codeVerifier: VERIFIER });
    expect(replay).toEqual({ ok: false, reason: "code_invalid" });
  });

  it("refuses a code whose five minutes have passed, and forgets it", async () => {
    const issued = await issue();

    clock += DEVICE_CODE_TTL_MS - 1_000;
    expect(await redeemDeviceCode({ baseDir, now, code: issued.code, codeVerifier: VERIFIER })).toEqual({
      ok: true,
      record: expect.objectContaining({ code: issued.code }),
    });

    const second = await issue();
    clock += DEVICE_CODE_TTL_MS + 1;
    const expired = await redeemDeviceCode({ baseDir, now, code: second.code, codeVerifier: VERIFIER });
    // An expired code is answered exactly as an invented one is.
    expect(expired).toEqual({ ok: false, reason: "code_invalid" });

    // A refusal writes nothing, so the dead record is still on disk until the
    // next write -- which drops it rather than carrying it forward.
    const third = await issue();
    expect(storedRecords().map((record) => record.code)).toEqual([third.code]);
  });

  it("burns a code after three wrong verifiers", async () => {
    const issued = await issue();

    for (let attempt = 1; attempt < DEVICE_CODE_MAX_ATTEMPTS; attempt += 1) {
      expect(await redeemDeviceCode({ baseDir, now, code: issued.code, codeVerifier: `${VERIFIER}-wrong` })).toEqual({
        ok: false,
        reason: "verifier_mismatch",
      });
      expect(storedRecords()[0]?.attempts).toBe(attempt);
    }

    expect(await redeemDeviceCode({ baseDir, now, code: issued.code, codeVerifier: `${VERIFIER}-wrong` })).toEqual({
      ok: false,
      reason: "too_many_attempts",
    });
    expect(storedRecords()).toEqual([]);
    // The real verifier is worth nothing once the code is gone.
    expect(await redeemDeviceCode({ baseDir, now, code: issued.code, codeVerifier: VERIFIER })).toEqual({
      ok: false,
      reason: "code_invalid",
    });
  });

  it("keeps codes apart", async () => {
    const mine = await issue({ userId: "user-a", deviceName: "Laptop" });
    const theirs = await issue({ userId: "user-b", deviceName: "Desktop" });
    expect(mine.code).not.toBe(theirs.code);
    expect(storedRecords()).toHaveLength(2);

    const redeemed = await redeemDeviceCode({ baseDir, now, code: theirs.code, codeVerifier: VERIFIER });
    expect(redeemed.ok && redeemed.record.userId).toBe("user-b");
    expect(storedRecords().map((record) => record.code)).toEqual([mine.code]);
  });

  it("stores a browser extension's sign-in as its own platform", async () => {
    // The four things that may sign in: three computers and the extension.
    expect(DEVICE_CODE_PLATFORMS).toEqual(["windows", "macos", "linux", "browser"]);

    const issued = await issue({
      platform: "browser",
      deviceName: "Sidekick in Brave on Windows",
      redirectUri: "https://nkjfmhcjdnbakpgkhlmldcgkhbanjfpo.chromiumapp.org/",
    });
    expect(storedRecords()[0]).toMatchObject({
      platform: "browser",
      deviceName: "Sidekick in Brave on Windows",
      redirectUri: "https://nkjfmhcjdnbakpgkhlmldcgkhbanjfpo.chromiumapp.org/",
    });

    const redeemed = await redeemDeviceCode({ baseDir, now, code: issued.code, codeVerifier: VERIFIER });
    expect(redeemed.ok && redeemed.record.platform).toBe("browser");
  });

  it("answers an empty or unknown code without touching the store", async () => {
    await issue();
    expect(await redeemDeviceCode({ baseDir, now, code: "  ", codeVerifier: VERIFIER })).toEqual({
      ok: false,
      reason: "code_invalid",
    });
    expect(await redeemDeviceCode({ baseDir, now, code: "not-a-code", codeVerifier: VERIFIER })).toEqual({
      ok: false,
      reason: "code_invalid",
    });
    expect(storedRecords()).toHaveLength(1);
  });
});

describe("what a code's exchange may mint", () => {
  const OWN_PAGE = "https://instance.example/connect-device";
  const EXTENSION_ADDRESS = "https://nkjfmhcjdnbakpgkhlmldcgkhbanjfpo.chromiumapp.org/";
  const NODE_ONLY = ["node"];
  const COMPANION = ["node", "operator", "renewal-key"];

  it("grants operator authority only to a code that travels to the program that asked for it", async () => {
    expect(DEVICE_CODE_MINTS).toEqual(COMPANION);
    const cases: Array<[Parameters<typeof issue>[0], string[]]> = [
      // A loopback listener on the computer that asked, as the apps sign in.
      [{ platform: "windows", redirectUri: "http://127.0.0.1:53125/callback" }, COMPANION],
      [{ platform: "macos", redirectUri: "http://localhost:53125/callback" }, COMPANION],
      // The extension reading its code from the tab it opened here.
      [{ platform: "browser", redirectUri: OWN_PAGE }, COMPANION],
      // A computer coming back to this page has nothing listening: the page
      // shows its code to a person, who carries it to a terminal.
      [{ platform: "linux", redirectUri: OWN_PAGE }, NODE_ONLY],
      [{ platform: "windows", redirectUri: OWN_PAGE }, NODE_ONLY],
      [{ platform: "macos", redirectUri: OWN_PAGE }, NODE_ONLY],
      // The extension's reserved address, unused since 2026-09-20.
      [{ platform: "browser", redirectUri: EXTENSION_ADDRESS }, NODE_ONLY],
    ];
    for (const [overrides, grant] of cases) {
      const issued = await issue(overrides);
      const stored = storedRecords().find((record) => record.code === issued.code);
      expect(stored?.grant, JSON.stringify(overrides)).toEqual(grant);
      const redeemed = await redeemDeviceCode({ baseDir, now, code: issued.code, codeVerifier: VERIFIER });
      expect(redeemed.ok && redeemed.record.grant, JSON.stringify(overrides)).toEqual(grant);
    }
  });

  it("gives a code issued before grants existed the grant it would be issued today, and keeps a stored one", async () => {
    // Codes in flight across the deploy that adds grants carry none.
    const legacy = (code: string, redirectUri: string, platform: string, extra: object = {}) => ({
      code,
      ts: clock,
      userId: "seed-user",
      state: "state-nonce-value",
      challenge: deriveCodeChallenge(VERIFIER),
      redirectUri,
      deviceName: "web-01",
      platform,
      createdAt: new Date(clock).toISOString(),
      attempts: 0,
      ...extra,
    });
    const file = path.join(baseDir, "devices", "device-codes.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        "shown-code": legacy("shown-code", OWN_PAGE, "linux"),
        "loopback-code": legacy("loopback-code", "http://127.0.0.1:53125/callback", "windows"),
        // A stored grant is what the code was issued with, so it stands even
        // where today's rule would give more.
        "narrowed-code": legacy("narrowed-code", "http://127.0.0.1:53125/callback", "windows", { grant: ["node"] }),
        // One this build cannot read is no grant at all, and the rule decides.
        "unreadable-code": legacy("unreadable-code", OWN_PAGE, "linux", { grant: ["node", "admin"] }),
      }),
    );

    const grantOf = async (code: string) => {
      const redeemed = await redeemDeviceCode({ baseDir, now, code, codeVerifier: VERIFIER });
      return redeemed.ok ? redeemed.record.grant : redeemed.reason;
    };
    expect(await grantOf("shown-code")).toEqual(NODE_ONLY);
    expect(await grantOf("loopback-code")).toEqual(COMPANION);
    expect(await grantOf("narrowed-code")).toEqual(NODE_ONLY);
    expect(await grantOf("unreadable-code")).toEqual(NODE_ONLY);
  });
});
