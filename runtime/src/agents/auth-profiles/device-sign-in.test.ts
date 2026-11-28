import { afterEach, describe, expect, it, vi } from "vitest";
import { copilotDeviceSignIn } from "../../../extensions/github-copilot/device-sign-in.js";
import type { ProviderDeviceTokenPoll } from "../../plugins/types.js";
import {
  clearDeviceSignInsForTests,
  type DeviceSignInDeps,
  deviceSignInStatus,
  MAX_PENDING_DEVICE_SIGN_INS,
  MAX_PENDING_DEVICE_SIGN_INS_IN_ALL,
  OPERATOR_SIGN_IN_STARTER as OPERATOR,
  startDeviceSignIn,
} from "./device-sign-in.js";

/**
 * Generic OAuth device-code sign-in state machine, exercised with GitHub Copilot's messages.
 * Pinned: the gateway alone polls the provider at its interval, five seconds slower after each
 * slow_down; reading a sign-in's state never reaches the provider, however often a page or an
 * agent asks; the device code is never in what a caller is told and is dropped once the sign-in
 * ends; a caller names a sign-in only by an id this gateway issued; at most three wait at once
 * per starter (ten in all); an expired code ends without polling; the account is stored once.
 */

const DEVICE = "device-code-held-by-the-gateway";
const TOKENS = { access: "ghu_access", refresh: "ghr_refresh", expires: 9_999 }; // secret-scan-ok: fake token shapes

/** Lets a poll, and the store after it, run to their end. */
async function settle() {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function harness(polls: ProviderDeviceTokenPoll[], options: { complete?: DeviceSignInDeps["complete"] } = {}) {
  // The real clock's now, so a state read on the real clock keeps what the fake one finished.
  let now = Date.now();
  const scheduled: Array<{ run: () => void; ms: number }> = [];
  const poll = vi.fn(async (_deviceCode: string) => polls.shift() ?? { status: "pending" as const });
  const stored: DeviceSignInDeps["complete"] = async () => ({
    ok: true,
    profileId: "github-copilot:octo",
    outcome: "connected",
    created: true,
    expiresAt: TOKENS.expires,
    login: "octocat",
  });
  const complete = vi.fn(options.complete ?? stored);
  const deps: DeviceSignInDeps = {
    requestCode: vi.fn(async () => ({
      ok: true as const,
      code: {
        deviceCode: DEVICE,
        userCode: "WDJB-MJHT",
        verificationUri: "https://github.com/login/device",
        expiresInMs: 900_000,
        intervalMs: 5_000,
      },
    })),
    poll,
    complete,
    messages: copilotDeviceSignIn.messages,
    now: () => now,
    schedule: (run, ms) => scheduled.push({ run, ms }),
  };
  /** Runs the next scheduled poll and lets it settle. */
  const tick = async () => {
    const next = scheduled.shift();
    if (!next) {
      throw new Error("nothing scheduled");
    }
    now += next.ms;
    next.run();
    await settle();
    return next.ms;
  };
  const start = now;
  return { deps, poll, complete, scheduled, tick, start, advance: (ms: number) => (now += ms) };
}

afterEach(() => clearDeviceSignInsForTests());

describe("device sign-in state machine", () => {
  it("polls at the provider interval until the person approves, then stores the account once", async () => {
    const h = harness([{ status: "pending" }, { status: "done", tokens: TOKENS }]);
    const started = await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    expect(started.signIn).toEqual({
      sessionId: expect.any(String),
      status: "pending",
      userCode: "WDJB-MJHT",
      verificationUri: "https://github.com/login/device",
      expiresAt: h.start + 900_000,
    });
    expect(h.poll).not.toHaveBeenCalled();

    expect(await h.tick()).toBe(5_000);
    expect(h.poll).toHaveBeenCalledWith(DEVICE);
    expect(deviceSignInStatus(started.signIn.sessionId, OPERATOR)?.status).toBe("pending");

    await h.tick();
    expect(h.complete).toHaveBeenCalledOnce();
    expect(h.complete.mock.calls[0]?.[0]).toMatchObject({ tokens: TOKENS });
    expect(deviceSignInStatus(started.signIn.sessionId, OPERATOR)).toMatchObject({
      status: "done",
      profileId: "github-copilot:octo",
      login: "octocat",
    });
    expect(h.scheduled).toHaveLength(0);
  });

  it("never tells a caller the device code, and drops it once the sign-in ends", async () => {
    const h = harness([{ status: "done", tokens: TOKENS }]);
    const started = await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps });
    if (!started.ok) {
      throw new Error("did not start");
    }
    expect(JSON.stringify(started)).not.toContain(DEVICE);
    expect(JSON.stringify(deviceSignInStatus(started.signIn.sessionId, OPERATOR))).not.toContain(DEVICE);
    await h.tick();
    expect(JSON.stringify(deviceSignInStatus(started.signIn.sessionId, OPERATOR))).not.toContain(DEVICE);
  });

  it("is read without reaching the provider, however often it is asked", async () => {
    const h = harness([]);
    const started = await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps });
    if (!started.ok) {
      throw new Error("did not start");
    }
    for (let i = 0; i < 500; i += 1) {
      deviceSignInStatus(started.signIn.sessionId, OPERATOR);
    }
    expect(h.poll).not.toHaveBeenCalled();
    expect(h.scheduled).toHaveLength(1);
  });

  it("asks five seconds slower after each slow_down", async () => {
    const h = harness([{ status: "slow_down" }, { status: "slow_down" }, { status: "pending" }]);
    await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps });
    expect(await h.tick()).toBe(5_000);
    expect(await h.tick()).toBe(10_000);
    expect(await h.tick()).toBe(15_000);
    expect(h.scheduled[0]?.ms).toBe(15_000);
  });

  it("answers nothing for an id it did not issue", async () => {
    const h = harness([]);
    const started = await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps });
    if (!started.ok) {
      throw new Error("did not start");
    }
    for (const id of ["", DEVICE, `${started.signIn.sessionId}x`, "../" + started.signIn.sessionId, "WDJB-MJHT"]) {
      expect(deviceSignInStatus(id, OPERATOR)).toBeUndefined();
    }
  });

  it(`lets at most ${MAX_PENDING_DEVICE_SIGN_INS} wait at once, and asks for no code past them`, async () => {
    const h = harness([]);
    for (let i = 0; i < MAX_PENDING_DEVICE_SIGN_INS; i += 1) {
      expect((await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps })).ok).toBe(true);
    }
    const refused = await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps });
    expect(refused).toEqual({ ok: false, error: expect.stringContaining("already waiting") });
    expect(h.deps.requestCode).toHaveBeenCalledTimes(MAX_PENDING_DEVICE_SIGN_INS);
  });

  it("holds the cap against starts made at once, while codes are still being requested", async () => {
    const h = harness([]);
    const starts = await Promise.all(
      Array.from(
        { length: MAX_PENDING_DEVICE_SIGN_INS + 5 },
        async () => await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps }),
      ),
    );
    expect(starts.filter((start) => start.ok)).toHaveLength(MAX_PENDING_DEVICE_SIGN_INS);
    expect(h.deps.requestCode).toHaveBeenCalledTimes(MAX_PENDING_DEVICE_SIGN_INS);
  });

  it("ends an expired code without polling again", async () => {
    const h = harness([]);
    const started = await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps });
    if (!started.ok) {
      throw new Error("did not start");
    }
    h.advance(900_000);
    const next = h.scheduled.shift();
    next?.run();
    await settle();
    expect(h.poll).not.toHaveBeenCalled();
    expect(deviceSignInStatus(started.signIn.sessionId, OPERATOR)).toMatchObject({ status: "expired" });
  });

  it("ends on a decline, a dead code and a refused store, each in its own words", async () => {
    const declined = harness([{ status: "denied", code: "access_denied" }]);
    const a = await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: declined.deps });
    await declined.tick();
    expect(a.ok && deviceSignInStatus(a.signIn.sessionId, OPERATOR)).toMatchObject({
      status: "denied",
      error: "The sign-in was declined on GitHub.",
    });
    clearDeviceSignInsForTests();

    // A device code GitHub did not issue to Arc's app.
    const foreign = harness([{ status: "failed", code: "incorrect_device_code" }]);
    const b = await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: foreign.deps });
    await foreign.tick();
    expect(b.ok && deviceSignInStatus(b.signIn.sessionId, OPERATOR)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("incorrect_device_code"),
    });
    expect(foreign.complete).not.toHaveBeenCalled();
    clearDeviceSignInsForTests();

    const refused = harness([{ status: "done", tokens: TOKENS }], {
      complete: async () => ({ ok: false, code: "exchange_rejected", error: "This GitHub account has no Copilot." }),
    });
    const c = await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: refused.deps });
    await refused.tick();
    expect(c.ok && deviceSignInStatus(c.signIn.sessionId, OPERATOR)).toMatchObject({
      status: "failed",
      error: "This GitHub account has no Copilot.",
    });
  });

  it("reads a store that throws as failed, and keeps no token in what it says", async () => {
    const h = harness([{ status: "done", tokens: TOKENS }], {
      complete: async () => {
        throw new Error(`store failed with ${TOKENS.access}`);
      },
    });
    const started = await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps });
    if (!started.ok) {
      throw new Error("did not start");
    }
    await h.tick();
    const state = deviceSignInStatus(started.signIn.sessionId, OPERATOR);
    expect(state?.status).toBe("failed");
    expect(JSON.stringify(state)).not.toContain(TOKENS.access);
  });

  it("refuses to start when the provider gives no code, and keeps nothing", async () => {
    const h = harness([]);
    h.deps.requestCode = vi.fn(async () => ({
      ok: false as const,
      message: "GitHub did not start a sign-in (HTTP 503)",
    }));
    const result = await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps });
    expect(result).toEqual({
      ok: false,
      error: "GitHub did not start a sign-in (HTTP 503). Try again in a moment, or paste a GitHub token instead.",
    });
    expect(h.scheduled).toHaveLength(0);
  });

  // Security review of lane O3, finding 3: each starter has its own cap and reads only its own sign-ins.
  it("gives each starter its own cap of pending sign-ins, under one for all", async () => {
    const h = harness([]);
    for (let i = 0; i < MAX_PENDING_DEVICE_SIGN_INS; i += 1) {
      expect((await startDeviceSignIn({ provider: "github-copilot", starter: "agent:a", deps: h.deps })).ok).toBe(true);
    }
    expect((await startDeviceSignIn({ provider: "github-copilot", starter: "agent:a", deps: h.deps })).ok).toBe(false);
    // Another chat's and the operator's own sign-ins are not held by agent a's.
    expect((await startDeviceSignIn({ provider: "github-copilot", starter: "agent:b", deps: h.deps })).ok).toBe(true);
    expect((await startDeviceSignIn({ provider: "github-copilot", starter: OPERATOR, deps: h.deps })).ok).toBe(true);
    // Many chats together still meet the cap for all.
    let started = MAX_PENDING_DEVICE_SIGN_INS + 2;
    for (let chat = 0; started < MAX_PENDING_DEVICE_SIGN_INS_IN_ALL; chat += 1) {
      expect(
        (await startDeviceSignIn({ provider: "github-copilot", starter: `agent:c${chat}`, deps: h.deps })).ok,
      ).toBe(true);
      started += 1;
    }
    expect((await startDeviceSignIn({ provider: "github-copilot", starter: "agent:late", deps: h.deps })).ok).toBe(
      false,
    );
    expect(h.deps.requestCode).toHaveBeenCalledTimes(MAX_PENDING_DEVICE_SIGN_INS_IN_ALL);
  });

  it("answers a sign-in's state to its own starter and the operator, and to no other chat", async () => {
    const h = harness([]);
    const started = await startDeviceSignIn({ provider: "github-copilot", starter: "agent:a", deps: h.deps });
    if (!started.ok) {
      throw new Error("did not start");
    }
    expect(deviceSignInStatus(started.signIn.sessionId, "agent:a")?.status).toBe("pending");
    expect(deviceSignInStatus(started.signIn.sessionId, OPERATOR)?.status).toBe("pending");
    for (const reader of ["agent:b", "agent:a:sub", "runtime", "app:x:y", ""]) {
      expect(deviceSignInStatus(started.signIn.sessionId, reader), reader).toBeUndefined();
    }
  });

  it("tells its starter's listener once how it ended, and as whom", async () => {
    const h = harness([{ status: "done", tokens: TOKENS }]);
    const onEnd = vi.fn();
    h.deps.onEnd = onEnd;
    await startDeviceSignIn({ provider: "github-copilot", starter: "agent:a", deps: h.deps });
    await h.tick();
    expect(onEnd).toHaveBeenCalledOnce();
    expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ status: "done", login: "octocat" }), "agent:a");
    expect(JSON.stringify(onEnd.mock.calls)).not.toContain(DEVICE);
  });
});
