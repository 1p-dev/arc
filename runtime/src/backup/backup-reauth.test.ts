// The re-check for a secrets-ticked backup, a move code and every restore
// (reauth.ts), against a real auth service with a signed-in device: the
// password, and the fresh platform sign-in (#88).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlayerOneAuthService, type PlayerOneAuthService } from "../gateway/player-one-auth-service.js";
import { deriveCodeChallenge } from "../infra/device-code.js";
import {
  BROWSER_ADMIN_RESTORE_REQUIRED_MESSAGE,
  NO_SIGN_IN_RESTORE_MESSAGE,
  REAUTH_REFUSAL_MESSAGES,
  SIGN_IN_REQUIRED_RESTORE_MESSAGE,
  resetReauthLimiterForTests,
  signedInUserId,
  verifyReauthProof,
  verifySignedInAdminRestoreCaller,
} from "./reauth.js";

const PASSWORD = "operator reauth canary 41"; // secret-scan-ok: test credential

describe("the password re-check", () => {
  let baseDir: string;
  let service: PlayerOneAuthService;
  const signedIn = { connect: { device: { id: "browser-1" } } };

  beforeEach(async () => {
    resetReauthLimiterForTests();
    baseDir = mkdtempSync(path.join(tmpdir(), "backup-reauth-"));
    service = await createPlayerOneAuthService({
      env: {},
      seedUsername: "admin",
      seedPassword: PASSWORD,
      deviceBootstrapBaseDir: baseDir,
    });
    expect(await service.login("admin", PASSWORD, "browser-1")).not.toBeNull();
  });

  afterEach(async () => {
    resetReauthLimiterForTests();
    await service.whenSessionsPersisted();
    rmSync(baseDir, { recursive: true, force: true });
  });

  it("passes the password of the user signed in on the requesting device", async () => {
    await expect(verifyReauthProof({ proof: { password: PASSWORD }, client: signedIn, service })).resolves.toEqual({
      ok: true,
      userId: "seed-user",
    });
  });

  it("refuses a wrong or missing password", async () => {
    await expect(verifyReauthProof({ proof: { password: "not it" }, client: signedIn, service })).resolves.toEqual({
      ok: false,
      refusal: "reauth_failed",
    });
    for (const proof of [undefined, null, {}, { password: "" }, { password: 42 }, { password: "x".repeat(2000) }]) {
      await expect(verifyReauthProof({ proof, client: signedIn, service })).resolves.toEqual({
        ok: false,
        refusal: "reauth_required",
      });
    }
  });

  it("fails closed when no signed-in user is behind the connection", async () => {
    const proof = { password: PASSWORD };
    for (const client of [null, undefined, { connect: {} }, { connect: { device: { id: "" } } }]) {
      await expect(verifyReauthProof({ proof, client, service })).resolves.toEqual({
        ok: false,
        refusal: "reauth_unavailable",
      });
    }
    await expect(
      verifyReauthProof({ proof, client: { connect: { device: { id: "someone-else" } } }, service }),
    ).resolves.toEqual({ ok: false, refusal: "reauth_unavailable" });
    // No auth service in this process: nothing to check against.
    await expect(verifyReauthProof({ proof, client: signedIn })).resolves.toEqual({
      ok: false,
      refusal: "reauth_unavailable",
    });
  });

  it("locks the user out after five wrong passwords, the right one included", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(
        verifyReauthProof({ proof: { password: `guess ${attempt}` }, client: signedIn, service }),
      ).resolves.toMatchObject({ refusal: "reauth_failed" });
    }
    await expect(verifyReauthProof({ proof: { password: PASSWORD }, client: signedIn, service })).resolves.toEqual({
      ok: false,
      refusal: "reauth_locked",
    });
  });

  it("counts attempts sent in parallel before any password is hashed", async () => {
    const spy = vi.spyOn(service, "validateCredentials");
    const burst = await Promise.all(
      Array.from({ length: 20 }, (_, attempt) =>
        verifyReauthProof({ proof: { password: `burst ${attempt}` }, client: signedIn, service }),
      ),
    );
    expect(burst.filter((result) => !result.ok && result.refusal === "reauth_failed")).toHaveLength(5);
    expect(burst.filter((result) => !result.ok && result.refusal === "reauth_locked")).toHaveLength(15);
    expect(spy).toHaveBeenCalledTimes(5);
    await expect(verifyReauthProof({ proof: { password: PASSWORD }, client: signedIn, service })).resolves.toEqual({
      ok: false,
      refusal: "reauth_locked",
    });
  });

  it("refuses a signed-in user who is not an administrator, without checking the password", async () => {
    const member = await service.createUser("member", PASSWORD);
    expect(member?.role).toBe("user");
    expect(await service.login("member", PASSWORD, "browser-2")).not.toBeNull();
    const spy = vi.spyOn(service, "validateCredentials");
    await expect(
      verifyReauthProof({
        proof: { password: PASSWORD },
        client: { connect: { device: { id: "browser-2" } } },
        service,
      }),
    ).resolves.toEqual({ ok: false, refusal: "reauth_unavailable" });
    expect(spy).not.toHaveBeenCalled();
    expect(REAUTH_REFUSAL_MESSAGES.reauth_unavailable).toMatch(/administrator/);

    // Made an administrator, the same user passes with the same password.
    await service.updateUser(member!.id, { role: "admin" });
    await expect(
      verifyReauthProof({
        proof: { password: PASSWORD },
        client: { connect: { device: { id: "browser-2" } } },
        service,
      }),
    ).resolves.toEqual({ ok: true, userId: member!.id });
  });

  it("asks a user the platform signed in, who has no password to check, for a fresh sign-in, without hashing anything", async () => {
    const platformUser = service.upsertPlatformUser({ sub: "guid-1", email: "ann@example.com" });
    expect(platformUser).toMatchObject({ id: "guid-1", role: "admin" });
    service.generateToken(platformUser!, "browser-3", {
      platform: { refreshToken: "rt-1", idToken: "id-1", accessTokenExpiresAtMs: Date.now() + 300_000 }, // secret-scan-ok: inert fixture
    });
    const spy = vi.spyOn(service, "validateCredentials");
    await expect(
      verifyReauthProof({
        proof: { password: PASSWORD },
        client: { connect: { device: { id: "browser-3" } } },
        service,
      }),
    ).resolves.toEqual({ ok: false, refusal: "reauth_required" });
    expect(spy).not.toHaveBeenCalled();
    expect(signedInUserId({ connect: { device: { id: "browser-3" } } }, service)).toBe("guid-1");
  });

  it("clears the count on success, so a slip does not add up across days", async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await verifyReauthProof({ proof: { password: "slip" }, client: signedIn, service });
    }
    await expect(
      verifyReauthProof({ proof: { password: PASSWORD }, client: signedIn, service }),
    ).resolves.toMatchObject({ ok: true });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await verifyReauthProof({ proof: { password: "slip" }, client: signedIn, service });
    }
    await expect(
      verifyReauthProof({ proof: { password: PASSWORD }, client: signedIn, service }),
    ).resolves.toMatchObject({ ok: true });
  });

  it("names the signed-in user for audit actors, and nobody for a token-only client", () => {
    expect(signedInUserId(signedIn, service)).toBe("seed-user");
    expect(signedInUserId({ connect: {} }, service)).toBeNull();
    expect(signedInUserId(null, service)).toBeNull();
    expect(signedInUserId(signedIn)).toBeNull();
  });

  it("keeps nothing: the same proof is checked afresh each time and never echoed", async () => {
    const spy = vi.spyOn(service, "validateCredentials");
    await verifyReauthProof({ proof: { password: PASSWORD }, client: signedIn, service });
    await verifyReauthProof({ proof: { password: PASSWORD }, client: signedIn, service });
    expect(spy).toHaveBeenCalledTimes(2);
    const results = await Promise.all([
      verifyReauthProof({ proof: { password: "wrong" }, client: signedIn, service }),
      verifyReauthProof({ proof: { password: PASSWORD }, client: { connect: {} }, service }),
    ]);
    expect(JSON.stringify(results)).not.toContain(PASSWORD);
    expect(JSON.stringify(REAUTH_REFUSAL_MESSAGES)).not.toMatch(/canary/);
  });

  it("refuses non-browser internal marks without checking the password", async () => {
    const spy = vi.spyOn(service, "validateCredentials");
    const markedClients = [
      { ...signedIn, internal: { localHostOperator: true } },
      { ...signedIn, internal: { localRuntimeCapability: { scope: "local" } } },
      { ...signedIn, internal: { app: { source: "arc", name: "arc-live", credential: "appcred_0000" } } },
      { ...signedIn, internal: { apiKeyCaller: { keyId: "k1" } } },
      { ...signedIn, internal: { platformToken: { claims: { subject: "sub-1" } } } },
      { ...signedIn, internal: { platformCaller: { actor: "svc-1" } } },
    ];
    for (const client of markedClients) {
      await expect(verifyReauthProof({ proof: { password: PASSWORD }, client, service })).resolves.toEqual({
        ok: false,
        refusal: "reauth_unavailable",
      });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("checks scope, admin identity, and browser marks in verifySignedInAdminRestoreCaller", async () => {
    const adminClient = { connect: { device: { id: "browser-1" }, scopes: ["operator.admin"] } };
    expect(verifySignedInAdminRestoreCaller({ client: adminClient, service })).toEqual({
      ok: true,
      userId: "seed-user",
    });

    expect(
      verifySignedInAdminRestoreCaller({
        client: { connect: { device: { id: "browser-1" }, scopes: ["operator.read", "operator.write"] } },
        service,
      }),
    ).toEqual({ ok: false, code: "INVALID_REQUEST", message: "missing scope: operator.admin" });

    expect(verifySignedInAdminRestoreCaller({ client: adminClient, service: null })).toEqual({
      ok: false,
      code: "sign_in_required",
      message: NO_SIGN_IN_RESTORE_MESSAGE,
    });

    expect(
      verifySignedInAdminRestoreCaller({
        client: { connect: { device: { id: "unsigned-device" }, scopes: ["operator.admin"] } },
        service,
      }),
    ).toEqual({ ok: false, code: "sign_in_required", message: SIGN_IN_REQUIRED_RESTORE_MESSAGE });

    const member = await service.createUser("member-check", PASSWORD);
    expect(await service.login("member-check", PASSWORD, "browser-member")).not.toBeNull();
    expect(member?.role).toBe("user");
    expect(
      verifySignedInAdminRestoreCaller({
        client: { connect: { device: { id: "browser-member" }, scopes: ["operator.admin"] } },
        service,
      }),
    ).toEqual({ ok: false, code: "browser_operator_required", message: BROWSER_ADMIN_RESTORE_REQUIRED_MESSAGE });

    for (const internal of [
      { localHostOperator: true },
      { localRuntimeCapability: { scope: "local" } },
      { app: { source: "arc", name: "arc-live", credential: "appcred_0000" } },
      { apiKeyCaller: { keyId: "k1" } },
      { platformToken: { claims: { subject: "sub-1" } } },
      { platformCaller: { actor: "svc-1" } },
    ]) {
      expect(verifySignedInAdminRestoreCaller({ client: { ...adminClient, internal }, service })).toEqual({
        ok: false,
        code: "browser_operator_required",
        message: BROWSER_ADMIN_RESTORE_REQUIRED_MESSAGE,
      });
    }
  });
});

/** The page's PKCE verifier for a re-check, and the challenge its start carried. */
const VERIFIER = "page-verifier-for-the-backup-recheck-0123456789abcdef";
const CHALLENGE = deriveCodeChallenge(VERIFIER);
const CODE = "recheck-code-0123456789abcdefghijklmnop";

describe("the fresh sign-in re-check, for those the platform signs in (#88)", () => {
  let baseDir: string;
  let service: PlayerOneAuthService;
  const onDevice = { connect: { device: { id: "browser-3" } } };

  /** What the callback records after a fresh sign-in (platform-reauth.ts). */
  function recorded(overrides: Partial<{ sub: string; role: string; challenge: string }> = {}, code = CODE): void {
    service.storeOidcReauth(code, {
      sub: "guid-1",
      role: "admin",
      challenge: CHALLENGE,
      createdAtMs: Date.now(),
      ...overrides,
    });
  }

  function signInProof(code = CODE, codeVerifier = VERIFIER) {
    return { signIn: { code, codeVerifier } };
  }

  beforeEach(async () => {
    resetReauthLimiterForTests();
    baseDir = mkdtempSync(path.join(tmpdir(), "backup-reauth-platform-"));
    service = await createPlayerOneAuthService({
      env: {},
      seedUsername: "admin",
      seedPassword: PASSWORD,
      deviceBootstrapBaseDir: baseDir,
    });
    const platformUser = service.upsertPlatformUser({ sub: "guid-1", email: "ann@example.com" });
    service.generateToken(platformUser!, "browser-3", {
      platform: { refreshToken: "rt-1", idToken: "id-1", accessTokenExpiresAtMs: Date.now() + 300_000 }, // secret-scan-ok: inert fixture
    });
  });

  afterEach(async () => {
    resetReauthLimiterForTests();
    await service.whenSessionsPersisted();
    rmSync(baseDir, { recursive: true, force: true });
  });

  it("passes a fresh sign-in by the user signed in on the requesting device", async () => {
    recorded();
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toEqual({
      ok: true,
      userId: "guid-1",
    });
  });

  it("spends the code: the same proof sent again is refused", async () => {
    recorded();
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toMatchObject({
      ok: true,
    });
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toEqual({
      ok: false,
      refusal: "reauth_failed",
    });
  });

  it("refuses a code without the verifier of the page that started the sign-in, and spends it anyway", async () => {
    recorded();
    await expect(
      verifyReauthProof({
        proof: signInProof(CODE, "another-page-verifier-0123456789abcdefghijkl"),
        client: onDevice,
        service,
      }),
    ).resolves.toEqual({ ok: false, refusal: "reauth_failed" });
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toEqual({
      ok: false,
      refusal: "reauth_failed",
    });
  });

  it("refuses a fresh sign-in by another account, though the platform admitted it", async () => {
    recorded({ sub: "guid-2" });
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toEqual({
      ok: false,
      refusal: "reauth_failed",
    });
    // Nobody was added to the roster by it.
    expect(service.getUser("guid-2")).toBeNull();
  });

  it("refuses a fresh sign-in whose token no longer makes the person an administrator", async () => {
    recorded({ role: "user" });
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toEqual({
      ok: false,
      refusal: "reauth_failed",
    });
  });

  it("refuses a sign-in completion code spent as a re-check code: each is good only for what it was minted for", async () => {
    service.storeOidcCompletion(CODE, {
      userId: "guid-1",
      challenge: CHALLENGE,
      platform: { refreshToken: "rt-2", idToken: "id-2", accessTokenExpiresAtMs: Date.now() + 300_000 }, // secret-scan-ok: inert fixture
      createdAtMs: Date.now(),
    });
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toEqual({
      ok: false,
      refusal: "reauth_failed",
    });
    // The completion is untouched by it: the two stores never meet.
    expect(service.takeOidcCompletion(CODE)).not.toBeNull();
  });

  it("does not take a platform sign-in as the proof for a password account", async () => {
    expect(await service.login("admin", PASSWORD, "browser-4")).not.toBeNull();
    recorded({ sub: "seed-user" });
    await expect(
      verifyReauthProof({ proof: signInProof(), client: { connect: { device: { id: "browser-4" } } }, service }),
    ).resolves.toEqual({ ok: false, refusal: "reauth_required" });
  });

  it("refuses a code that was never issued, or has lapsed", async () => {
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toEqual({
      ok: false,
      refusal: "reauth_failed",
    });
  });

  it("reads only a well-formed sign-in proof, and asks again for anything else", async () => {
    recorded();
    for (const proof of [
      { signIn: null },
      { signIn: { code: CODE } },
      { signIn: { codeVerifier: VERIFIER } },
      { signIn: { code: "short", codeVerifier: VERIFIER } },
      { signIn: { code: `${CODE}/../x`, codeVerifier: VERIFIER } },
      { signIn: { code: CODE, codeVerifier: "too-short" } },
      { signIn: { code: CODE, codeVerifier: `${VERIFIER} ` } },
      { signIn: { code: "x".repeat(300), codeVerifier: VERIFIER } },
      { signIn: { code: 42, codeVerifier: VERIFIER } },
      { signIn: { code: CODE, codeVerifier: "v".repeat(129) } },
      { signIn: { code: encodeURIComponent(`${CODE}/..`), codeVerifier: VERIFIER } },
      // Both proofs at once is ambiguous, not stronger.
      { password: PASSWORD, signIn: { code: CODE, codeVerifier: VERIFIER } },
    ]) {
      await expect(verifyReauthProof({ proof, client: onDevice, service }), JSON.stringify(proof)).resolves.toEqual({
        ok: false,
        refusal: "reauth_required",
      });
    }
    // None of those touched the record: the real proof still passes.
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toMatchObject({
      ok: true,
    });
  });

  it("fails closed when no signed-in administrator is behind the connection, without spending the code", async () => {
    recorded();
    for (const client of [null, { connect: {} }, { connect: { device: { id: "someone-else" } } }]) {
      await expect(verifyReauthProof({ proof: signInProof(), client, service })).resolves.toEqual({
        ok: false,
        refusal: "reauth_unavailable",
      });
    }
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toMatchObject({
      ok: true,
    });
  });

  it("counts failed sign-in proofs toward the same lockout as wrong passwords", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(
        verifyReauthProof({ proof: signInProof(`guessed-code-${attempt}-0123456789`), client: onDevice, service }),
      ).resolves.toMatchObject({ refusal: "reauth_failed" });
    }
    recorded();
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toEqual({
      ok: false,
      refusal: "reauth_locked",
    });
    // Refused before the record was looked at: once the lock lifts, the code still works.
    resetReauthLimiterForTests();
    await expect(verifyReauthProof({ proof: signInProof(), client: onDevice, service })).resolves.toMatchObject({
      ok: true,
    });
  });
});
