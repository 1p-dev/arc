import { describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";
import { mintAppSession, readAppSession, renewDelayMs, APPS_SESSION_MINT } from "./app-session";

const ID = "0123456789abcdef0123456789abcdef";
const good = { credential: "appcred_" + "e".repeat(32), instanceId: ID, src: `/__files__/app_${ID}/`, expiresAt: 1_900_000_000_000 };
const res = (payload: unknown, ok = true): ResponseFrame => ({ type: "res", id: "1", ok, payload });

describe("an app session as the runtime mints it", () => {
  it("reads the contract's answer, optional siteWide flag, and an expiry given as a timestamp (control)", () => {
    expect(readAppSession(good)).toEqual(good);
    expect(readAppSession({ ...good, siteWide: true })).toEqual({ ...good, siteWide: true });
    expect(readAppSession({ ...good, siteWide: false })).toEqual(good);
    expect(readAppSession({ ...good, expiresAt: new Date(good.expiresAt).toISOString() })).toEqual(good);
    expect(readAppSession({ ...good, instanceId: `app_${ID}` })).toEqual({ ...good, instanceId: `app_${ID}` });
  });

  it("frames nothing but the instance's own /__files__/app_<id>/ address", () => {
    const hostile = [
      "https://evil.example.com/",
      "//evil.example.com/__files__/app_x/",
      "javascript:alert(1)",
      `/__files__/app_${ID}/../../admin`,
      `/__files__/app_${ID}/%2e%2e/`,
      `/__files__/app_${ID}`,
      `/__files__/app_${ID}/index.html`,
      `/__files__/app_other/`,
      `/__files__/${ID}/`,
      `\\__files__\\app_${ID}\\`,
      `/__FILES__/app_${ID}/`,
      `/apps/arc/arc-live`,
      "",
    ];
    for (const src of hostile) expect(readAppSession({ ...good, src }), src).toBeNull();
    for (const instanceId of ["../x", "a/b", "", "a".repeat(129), "x y"]) {
      expect(readAppSession({ ...good, instanceId, src: `/__files__/app_${instanceId}/` }), instanceId).toBeNull();
    }
  });

  it("refuses an answer with no credential, an oversized one, or no expiry", () => {
    expect(readAppSession({ ...good, credential: "" })).toBeNull();
    expect(readAppSession({ ...good, credential: "x".repeat(513) })).toBeNull();
    expect(readAppSession({ ...good, expiresAt: "soon" })).toBeNull();
    expect(readAppSession(null)).toBeNull();
  });

  it("mints on the connection it is given with the app's ref, and throws a refusal's own sentence", async () => {
    const uiRequest = vi.fn(async () => res(good));
    await expect(mintAppSession(uiRequest, { source: "arc", name: "arc-live" })).resolves.toEqual(good);
    expect(uiRequest).toHaveBeenCalledWith(APPS_SESSION_MINT, { source: "arc", name: "arc-live" });
    const refused = vi.fn(async () => res({ ok: false, code: "not_found", message: "There is no such app." }));
    await expect(mintAppSession(refused, { source: "arc", name: "nope" })).rejects.toMatchObject({ code: "not_found", message: "There is no such app." });
    const bad = vi.fn(async () => res({ ...good, src: "https://evil.example.com/" }));
    await expect(mintAppSession(bad, { source: "arc", name: "arc-live" })).rejects.toMatchObject({ code: "bad_answer" });
  });

  it("forwards optional pageId and itemId on mint and preserves refusal reason for site_wide_not_confirmed", async () => {
    const uiRequest = vi.fn(async () => res({ ...good, siteWide: true }));
    await expect(
      mintAppSession(uiRequest, {
        source: "project",
        projectId: "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b",
        name: "spend",
        pageId: "dashboard",
        itemId: "spend",
      }),
    ).resolves.toEqual({ ...good, siteWide: true });
    expect(uiRequest).toHaveBeenCalledWith(APPS_SESSION_MINT, {
      source: "project",
      projectId: "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b",
      name: "spend",
      pageId: "dashboard",
      itemId: "spend",
    });

    const unconfirmed = vi.fn(async () =>
      res({
        ok: false,
        code: "site_wide_not_confirmed",
        reason: "pretend_project",
        message: "Whole-site access requires confirmation.",
      }),
    );
    await expect(
      mintAppSession(unconfirmed, {
        source: "project",
        projectId: "8f4a5dbc-6e7a-4b9c-9d2e-3f4a5b6c7d8e",
        name: "probe",
        pageId: "dashboard",
        itemId: "probe",
      }),
    ).rejects.toMatchObject({
      code: "site_wide_not_confirmed",
      reason: "pretend_project",
      message: "Whole-site access requires confirmation.",
    });
  });
});

describe("when a credential is renewed", () => {
  const now = 1_000_000;
  it("is at two-thirds of the lifetime left", () => {
    expect(renewDelayMs(now + 15 * 60_000, now)).toBe(10 * 60_000);
    expect(renewDelayMs(now + 3 * 60_000, now)).toBe(2 * 60_000);
  });

  it("never waits past the longest lifetime, nor renews in a loop when the clocks disagree", () => {
    expect(renewDelayMs(now + 60 * 60_000, now)).toBe(10 * 60_000);
    expect(renewDelayMs(now - 5 * 60_000, now)).toBe(30_000);
    expect(renewDelayMs(now + 1_000, now)).toBe(30_000);
  });
});
