// The password re-check for a secrets-ticked backup, a move code and every
// restore (reauth.ts), against a real auth service with a signed-in device.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlayerOneAuthService, type PlayerOneAuthService } from "../gateway/player-one-auth-service.js";
import { REAUTH_REFUSAL_MESSAGES, resetReauthLimiterForTests, signedInUserId, verifyReauthProof } from "./reauth.js";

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

  afterEach(() => {
    resetReauthLimiterForTests();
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

  it("refuses a user the platform signed in, who has no password to check, without hashing anything", async () => {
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
    ).resolves.toEqual({ ok: false, refusal: "reauth_unavailable" });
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
});
