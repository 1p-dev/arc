import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEVICE_CODE_APP_LINK_REDIRECT,
  DEVICE_CODE_DEVICE_NAME_MAX_LENGTH,
  DEVICE_CODE_MAX_ATTEMPTS,
  DEVICE_CODE_MINTS,
  DEVICE_CODE_PLATFORMS,
  DEVICE_CODE_TTL_MS,
  decideDeviceCode,
  withdrawDeviceCode,
  deriveCodeChallenge,
  deviceCodeGrantFor,
  deviceCodeStatus,
  isAppRedirect,
  issueDeviceCode,
  redeemDeviceCode,
  type DeviceCodeRecord,
} from "./device-code.js";
import { approveDevicePairing, requestDevicePairing } from "./device-pairing.js";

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
    ownOrigin: "https://instance.example",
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
    expect(DEVICE_CODE_PLATFORMS).toEqual(["windows", "macos", "linux", "browser", "ios", "android"]);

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

  // A loopback address is a companion's listener only where nothing else could
  // be listening there. An instance reached on loopback listens there itself.
  it("gives a computer that comes back to a loopback instance's own page the node alone", () => {
    const grant = (
      redirectUri: string,
      platform: Parameters<typeof deviceCodeGrantFor>[0]["platform"],
      ownOrigin: string | null,
    ) => deviceCodeGrantFor({ redirectUri, platform, ownOrigin });
    const LOCAL = "http://localhost:18789";
    // The instance's own page, by either loopback name and on any path.
    for (const redirectUri of [
      "http://localhost:18789/connect-device",
      "http://127.0.0.1:18789/connect-device",
      "http://localhost:18789/callback",
      "http://localhost:18789/",
    ]) {
      expect(grant(redirectUri, "linux", LOCAL), redirectUri).toEqual(NODE_ONLY);
      expect(grant(redirectUri, "windows", LOCAL), redirectUri).toEqual(NODE_ONLY);
    }
    expect(grant("http://127.0.0.1:18789/connect-device", "linux", "http://[::1]:18789")).toEqual(NODE_ONLY);
    // Whatever name the instance is reached by: a companion cannot be listening
    // on the instance's own port.
    for (const reached of ["http://127.0.0.2:18789", "http://0.0.0.0:18789", "https://nas.local:18789"]) {
      expect(grant("http://localhost:18789/connect-device", "linux", reached), reached).toEqual(NODE_ONLY);
      expect(grant("http://127.0.0.1:53125/callback", "windows", reached), reached).toEqual(COMPANION);
    }
    // Default ports are the same port however they are written.
    expect(grant("http://127.0.0.1/callback", "linux", "http://localhost")).toEqual(NODE_ONLY);
    expect(grant("http://127.0.0.1:80/callback", "linux", "http://localhost")).toEqual(NODE_ONLY);
    // A companion on a port of its own is the program that asked.
    expect(grant("http://127.0.0.1:53125/callback", "windows", LOCAL)).toEqual(COMPANION);
    expect(grant("http://localhost:53125/callback", "linux", LOCAL)).toEqual(COMPANION);
    // Another port on the same name is not the instance, and a remote instance
    // has no loopback of its own to be mistaken for.
    expect(grant("http://localhost:18790/callback", "macos", LOCAL)).toEqual(COMPANION);
    expect(grant("http://localhost:18789/callback", "macos", "https://instance.example")).toEqual(COMPANION);
    // The extension on a loopback instance's own page keeps its sign-in.
    expect(grant("http://localhost:18789/connect-device", "browser", LOCAL)).toEqual(COMPANION);
    // Loopback companion ports belong to desktop platforms alone.
    for (const platform of ["browser", "ios", "android"] as const) {
      expect(grant("http://127.0.0.1:53125/callback", platform, LOCAL), platform).toEqual(NODE_ONLY);
      expect(grant("http://localhost:53125/callback", platform, "https://instance.example"), platform).toEqual(
        NODE_ONLY,
      );
      expect(grant("http://127.0.0.1:18789/connect-device", platform, LOCAL), platform).toEqual(NODE_ONLY);
    }
  });

  // The extension is the only platform that reads its own code off the page.
  it("grants the full sign-in to the browser platform only on this instance's own page", () => {
    const own = "https://instance.example";
    const browser = (redirectUri: string, ownOrigin: string | null) =>
      deviceCodeGrantFor({ redirectUri, platform: "browser", ownOrigin });
    expect(browser(`${own}/connect-device`, own)).toEqual(COMPANION);
    // Another instance's page, another host, a look-alike and the reserved
    // address are none of them this instance's own page.
    expect(browser("https://other.example/connect-device", own)).toEqual(NODE_ONLY);
    expect(browser("https://instance.example.evil.test/connect-device", own)).toEqual(NODE_ONLY);
    expect(browser("https://instance.example:8443/connect-device", own)).toEqual(NODE_ONLY);
    expect(browser(EXTENSION_ADDRESS, own)).toEqual(NODE_ONLY);
    expect(browser("https://evil.example/", own)).toEqual(NODE_ONLY);
    // Nor is a page this instance cannot name, or a path that is not the page.
    expect(browser(`${own}/connect-device`, null)).toEqual(NODE_ONLY);
    expect(browser(`${own}/connect-device`, "https://other.example")).toEqual(NODE_ONLY);
    expect(browser(`${own}/connect-device?x=1`, own)).toEqual(NODE_ONLY);
    expect(browser(`${own}/elsewhere`, own)).toEqual(NODE_ONLY);
    expect(browser("not a url", own)).toEqual(NODE_ONLY);
  });

  it("grants the full sign-in to a phone app only at the app's own address, and to nothing else that names it", async () => {
    const own = "https://instance.example";
    const APP = "dev.1p.sidekick:/connect";
    const grant = (platform: Parameters<typeof deviceCodeGrantFor>[0]["platform"], redirectUri: string) =>
      deviceCodeGrantFor({ redirectUri, platform, ownOrigin: own });
    expect(grant("ios", APP)).toEqual(COMPANION);
    expect(grant("android", APP)).toEqual(COMPANION);
    // A phone that comes back to this page shows its code to a person, as a computer does.
    expect(grant("ios", `${own}/connect-device`)).toEqual(NODE_ONLY);
    expect(grant("android", `${own}/connect-device`)).toEqual(NODE_ONLY);
    // The app's address is a phone's alone, and is matched whole.
    expect(grant("macos", APP)).toEqual(NODE_ONLY);
    expect(grant("browser", APP)).toEqual(NODE_ONLY);
    for (const lookalike of [
      "dev.1p.sidekick:/connect?code=stolen",
      "dev.1p.sidekick:/connect#x",
      "dev.1p.sidekick://connect",
      "dev.1p.sidekick:/other",
      "dev.1p.sidekick.evil:/connect",
      "DEV.1P.SIDEKICK:/connect",
    ]) {
      expect(grant("ios", lookalike), lookalike).toEqual(NODE_ONLY);
    }

    const issued = await issue({ platform: "ios", redirectUri: APP });
    const redeemed = await redeemDeviceCode({ baseDir, now, code: issued.code, codeVerifier: VERIFIER });
    expect(redeemed.ok && redeemed.record.platform).toBe("ios");
    expect(redeemed.ok && redeemed.record.grant).toEqual(COMPANION);
  });

  it("takes the app's verified https link as its address too, whole, from a phone alone", async () => {
    const own = "https://instance.example";
    const LINK = "https://1p.dev/sidekick-app/connect";
    expect(DEVICE_CODE_APP_LINK_REDIRECT).toBe(LINK);
    expect(isAppRedirect(LINK)).toBe(true);
    // The scheme stays, for the apps already installed.
    expect(isAppRedirect("dev.1p.sidekick:/connect")).toBe(true);
    const grant = (platform: Parameters<typeof deviceCodeGrantFor>[0]["platform"], redirectUri: string) =>
      deviceCodeGrantFor({ redirectUri, platform, ownOrigin: own });
    expect(grant("ios", LINK)).toEqual(COMPANION);
    expect(grant("android", LINK)).toEqual(COMPANION);
    expect(grant("macos", LINK)).toEqual(NODE_ONLY);
    expect(grant("browser", LINK)).toEqual(NODE_ONLY);
    for (const lookalike of [
      `${LINK}/`,
      `${LINK}?code=stolen`,
      `${LINK}#x`,
      "https://1p.dev/sidekick-app/sign-in",
      "https://1P.dev/sidekick-app/connect",
      "http://1p.dev/sidekick-app/connect",
      "https://1p.dev:443/sidekick-app/connect",
      "https://www.1p.dev/sidekick-app/connect",
      "https://1p.dev.evil.example/sidekick-app/connect",
      "https://evil.example/sidekick-app/connect",
    ]) {
      expect(isAppRedirect(lookalike), lookalike).toBe(false);
      expect(grant("android", lookalike), lookalike).toEqual(NODE_ONLY);
    }

    // A QR code made for it waits for approval as the scheme's does.
    const issued = await issue({ platform: "android", redirectUri: LINK, approveAfterClaim: true });
    expect(issued.approval).toBe("after-claim");
    expect(issued.grant).toEqual(COMPANION);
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
        // The extension's code in flight across the deploy: the record does not
        // say which instance's page it names, so it pairs the node and the
        // extension signs in again for the rest.
        "extension-code": legacy("extension-code", OWN_PAGE, "browser"),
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
    expect(await grantOf("extension-code")).toEqual(NODE_ONLY);
    expect(await grantOf("narrowed-code")).toEqual(NODE_ONLY);
    expect(await grantOf("unreadable-code")).toEqual(NODE_ONLY);
  });
});

describe("a phone's QR code waits for the person to approve the phone that scanned it", () => {
  const phone = {
    redirectUri: "dev.1p.sidekick:/connect",
    platform: "ios" as const,
    deviceName: "iPhone (QR code)",
    approveAfterClaim: true,
  };
  const redeem = (code: string, deviceId: string | null, codeVerifier = VERIFIER, deviceName = "Alex's iPhone") =>
    redeemDeviceCode({ baseDir, now, code, codeVerifier, deviceId, deviceName });
  const pending = (newClaim: boolean) => ({
    ok: false,
    reason: "pending",
    newClaim,
    claim: expect.objectContaining({ deviceId: "phone-1", deviceName: "Alex's iPhone" }),
  });

  it("claims, shows the phone by name and confirmation code, and signs in only once approved", async () => {
    const issued = await issue(phone);
    expect(issued.approval).toBe("after-claim");
    expect(await deviceCodeStatus({ baseDir, now, code: issued.code, userId: "seed-user" })).toEqual({
      state: "waiting",
    });

    const claimed = await redeem(issued.code, "phone-1");
    expect(claimed).toEqual(pending(true));
    const confirmationCode = !claimed.ok && claimed.reason === "pending" ? claimed.claim.confirmationCode : "";
    expect(confirmationCode).toMatch(/^\d{6}$/);
    expect(await deviceCodeStatus({ baseDir, now, code: issued.code, userId: "seed-user" })).toEqual({
      state: "claimed",
      deviceName: "Alex's iPhone",
      platform: "ios",
      confirmationCode,
    });
    // Asking again before the answer buys nothing and spends nothing, and shows the same digits.
    expect(await redeem(issued.code, "phone-1")).toEqual(pending(false));
    expect(await redeem(issued.code, "phone-1")).toMatchObject({ claim: { confirmationCode } });

    // Only the person who made the code can answer for it.
    expect(
      await decideDeviceCode({ baseDir, now, code: issued.code, userId: "someone-else", approve: true }),
    ).toBeNull();
    expect(
      await decideDeviceCode({ baseDir, now, code: issued.code, userId: "seed-user", approve: true }),
    ).toMatchObject({ deviceId: "phone-1", deviceName: "Alex's iPhone", confirmationCode });

    const signedIn = await redeem(issued.code, "phone-1");
    expect(signedIn.ok).toBe(true);
    expect(await redeem(issued.code, "phone-1")).toEqual({ ok: false, reason: "code_invalid" });
  });

  it("a second device with the same picture burns the code, and a refusal burns it too", async () => {
    const passedOn = await issue(phone);
    await redeem(passedOn.code, "phone-1");
    expect(await redeem(passedOn.code, "attacker-phone")).toEqual({ ok: false, reason: "claim_conflict" });
    expect(await redeem(passedOn.code, "phone-1")).toEqual({ ok: false, reason: "code_invalid" });

    const refused = await issue(phone);
    await redeem(refused.code, "phone-2");
    expect(
      await decideDeviceCode({ baseDir, now, code: refused.code, userId: "seed-user", approve: false }),
    ).toMatchObject({ deviceId: "phone-2" });
    expect(await redeem(refused.code, "phone-2")).toEqual({ ok: false, reason: "code_invalid" });
  });

  it("nothing is decided before a phone claims the code", async () => {
    const issued = await issue(phone);
    expect(await decideDeviceCode({ baseDir, now, code: issued.code, userId: "seed-user", approve: true })).toBeNull();
    expect(await deviceCodeStatus({ baseDir, now, code: issued.code, userId: "seed-user" })).toEqual({
      state: "waiting",
    });
  });

  it("the page takes back a code it has not approved, and only its own", async () => {
    const waiting = await issue(phone);
    expect(await withdrawDeviceCode({ baseDir, now, code: waiting.code, userId: "someone-else" })).toBe(false);
    expect(await withdrawDeviceCode({ baseDir, now, code: waiting.code, userId: "seed-user" })).toBe(true);
    expect(await redeem(waiting.code, "phone-1")).toEqual({ ok: false, reason: "code_invalid" });

    const claimed = await issue(phone);
    await redeem(claimed.code, "phone-1");
    expect(await withdrawDeviceCode({ baseDir, now, code: claimed.code, userId: "seed-user" })).toBe(true);
    expect(await deviceCodeStatus({ baseDir, now, code: claimed.code, userId: "seed-user" })).toEqual({
      state: "gone",
    });

    // Once approved the phone may be signing in that moment: leaving the page does not take it back.
    const approved = await issue(phone);
    await redeem(approved.code, "phone-1");
    await decideDeviceCode({ baseDir, now, code: approved.code, userId: "seed-user", approve: true });
    expect(await withdrawDeviceCode({ baseDir, now, code: approved.code, userId: "seed-user" })).toBe(false);
    expect((await redeem(approved.code, "phone-1")).ok).toBe(true);
  });

  it("shows the name a phone claims with only once it is cleaned and cut to length", async () => {
    const issued = await issue(phone);
    await redeem(issued.code, "phone-1", VERIFIER, `  Bob\u202E's\u0000  \u200Bphone ${"x".repeat(100)}`);
    const status = await deviceCodeStatus({ baseDir, now, code: issued.code, userId: "seed-user" });
    const shown = status.state === "claimed" ? status.deviceName : "";
    expect(shown.startsWith("Bob's phone xxx")).toBe(true);
    expect(shown).toHaveLength(DEVICE_CODE_DEVICE_NAME_MAX_LENGTH);

    // A name with nothing visible left falls back to the one the page issued the code with.
    const blank = await issue(phone);
    await redeem(blank.code, "phone-2", VERIFIER, "\u202E\u0007 ");
    expect(await deviceCodeStatus({ baseDir, now, code: blank.code, userId: "seed-user" })).toMatchObject({
      deviceName: "iPhone (QR code)",
    });
  });

  it("a device that is already paired cannot claim it, and the code stays for the phone it was made for", async () => {
    const asked = await requestDevicePairing(
      { deviceId: "operators-laptop", publicKey: "laptop-public-key", role: "operator", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(asked.request.requestId, baseDir);
    const issued = await issue(phone);

    expect(await redeem(issued.code, "operators-laptop")).toEqual({ ok: false, reason: "device_paired" });
    expect(await deviceCodeStatus({ baseDir, now, code: issued.code, userId: "seed-user" })).toEqual({
      state: "waiting",
    });
    expect(await redeem(issued.code, "phone-1")).toMatchObject({ reason: "pending", newClaim: true });
  });

  it("needs the verifier and a device id", async () => {
    const issued = await issue(phone);
    expect(await redeem(issued.code, null)).toEqual({ ok: false, reason: "code_invalid" });
    expect(await redeem(issued.code, "phone-1", "wrong-verifier-that-is-long-enough-for-pkce-xx")).toEqual({
      ok: false,
      reason: "verifier_mismatch",
    });
  });

  it("refuses to make a waiting code for anything but a phone app, rather than issuing one that signs in at once", async () => {
    await expect(issue({ approveAfterClaim: true })).rejects.toThrow();
    await expect(
      issue({ ...phone, platform: "android", redirectUri: "http://127.0.0.1:53125/callback" }),
    ).rejects.toThrow();
    await expect(issue({ ...phone, platform: "macos" })).rejects.toThrow();
  });

  it("an approval cannot outlive the code", async () => {
    const issued = await issue(phone);
    await redeem(issued.code, "phone-1");
    clock += DEVICE_CODE_TTL_MS + 1;
    expect(await decideDeviceCode({ baseDir, now, code: issued.code, userId: "seed-user", approve: true })).toBeNull();
    expect(await deviceCodeStatus({ baseDir, now, code: issued.code, userId: "seed-user" })).toEqual({ state: "gone" });
  });
});

describe("device code delivery and sign-in method", () => {
  const OWN = "https://instance.example";
  const OWN_PAGE = `${OWN}/connect-device`;
  const EXTENSION_ADDRESS = "https://nkjfmhcjdnbakpgkhlmldcgkhbanjfpo.chromiumapp.org/";

  it("records codeDelivery and signInMethod for each sign-in flow", async () => {
    const extensionPage = await issue({
      platform: "browser",
      redirectUri: OWN_PAGE,
      ownOrigin: OWN,
      takenInPage: true,
    });
    expect(extensionPage.codeDelivery).toBe("page");
    expect(extensionPage.signInMethod).toBe("extension-page");

    const extensionAddress = await issue({
      platform: "browser",
      redirectUri: OWN_PAGE,
      ownOrigin: OWN,
    });
    expect(extensionAddress.codeDelivery).toBe("redirect");
    expect(extensionAddress.signInMethod).toBe("extension-address");

    const extensionFalse = await issue({
      platform: "browser",
      redirectUri: OWN_PAGE,
      ownOrigin: OWN,
      takenInPage: false,
    });
    expect(extensionFalse.codeDelivery).toBe("redirect");
    expect(extensionFalse.signInMethod).toBe("extension-address");

    const loopback = await issue({
      platform: "windows",
      redirectUri: "http://127.0.0.1:53125/callback",
      ownOrigin: OWN,
    });
    expect(loopback.codeDelivery).toBeUndefined();
    expect(loopback.signInMethod).toBe("loopback");

    const terminal = await issue({
      platform: "linux",
      redirectUri: OWN_PAGE,
      ownOrigin: OWN,
    });
    expect(terminal.signInMethod).toBe("terminal-code");

    const legacyExt = await issue({
      platform: "browser",
      redirectUri: EXTENSION_ADDRESS,
      ownOrigin: OWN,
    });
    expect(legacyExt.signInMethod).toBe("terminal-code");

    const phoneApp = await issue({
      platform: "ios",
      redirectUri: DEVICE_CODE_APP_LINK_REDIRECT,
      ownOrigin: OWN,
    });
    expect(phoneApp.signInMethod).toBe("phone-app");

    const phoneQr = await issue({
      platform: "android",
      redirectUri: DEVICE_CODE_APP_LINK_REDIRECT,
      ownOrigin: OWN,
      approveAfterClaim: true,
    });
    expect(phoneQr.signInMethod).toBe("phone-qr");

    // Stored records preserve codeDelivery and signInMethod across reload.
    const redeemed = await redeemDeviceCode({ baseDir, now, code: extensionPage.code, codeVerifier: VERIFIER });
    expect(redeemed.ok && redeemed.record.codeDelivery).toBe("page");
    expect(redeemed.ok && redeemed.record.signInMethod).toBe("extension-page");
  });

  it("refuses takenInPage when non-boolean or outside browser self-return requests", async () => {
    await expect(
      issue({
        platform: "browser",
        redirectUri: OWN_PAGE,
        ownOrigin: OWN,
        takenInPage: "yes" as unknown as boolean,
      }),
    ).rejects.toThrow();
    await expect(
      issue({
        platform: "windows",
        redirectUri: "http://127.0.0.1:53125/callback",
        ownOrigin: OWN,
        takenInPage: true,
      }),
    ).rejects.toThrow();
    await expect(
      issue({
        platform: "windows",
        redirectUri: "http://127.0.0.1:53125/callback",
        ownOrigin: OWN,
        takenInPage: false,
      }),
    ).rejects.toThrow();
    await expect(
      issue({
        platform: "ios",
        redirectUri: DEVICE_CODE_APP_LINK_REDIRECT,
        ownOrigin: OWN,
        takenInPage: true,
      }),
    ).rejects.toThrow();
    await expect(
      issue({
        platform: "browser",
        redirectUri: EXTENSION_ADDRESS,
        ownOrigin: OWN,
        takenInPage: true,
      }),
    ).rejects.toThrow();
    await expect(
      issue({
        platform: "browser",
        redirectUri: OWN_PAGE,
        ownOrigin: null,
        takenInPage: true,
      }),
    ).rejects.toThrow();
  });

  it("leaves signInMethod undefined when reading an older record without one", async () => {
    const file = path.join(baseDir, "devices", "device-codes.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        legacyCode: {
          code: "legacyCode",
          ts: clock,
          userId: "seed-user",
          state: "state-nonce-value",
          challenge: deriveCodeChallenge(VERIFIER),
          redirectUri: OWN_PAGE,
          deviceName: "Browser",
          platform: "browser",
          grant: ["node", "operator", "renewal-key"],
          createdAt: new Date(clock).toISOString(),
          attempts: 0,
        },
      }),
    );
    const redeemed = await redeemDeviceCode({ baseDir, now, code: "legacyCode", codeVerifier: VERIFIER });
    expect(redeemed.ok).toBe(true);
    if (redeemed.ok) {
      expect(redeemed.record.signInMethod).toBeUndefined();
      expect(redeemed.record.codeDelivery).toBeUndefined();
    }
  });
});
