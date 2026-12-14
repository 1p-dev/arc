import { COPILOT_OAUTH_CLIENT_ID } from "player-one/plugin-sdk/provider-github-copilot";
import { describe, expect, it, vi } from "vitest";
import {
  DEVICE_GRANT_TYPE,
  GITHUB_DEVICE_CODE_URL,
  GITHUB_OAUTH_TOKEN_URL,
  pollCopilotDeviceToken,
  requestCopilotDeviceCode,
} from "./device-flow.js";

/**
 * GitHub's device flow for Arc's OAuth App, as GitHub answers it. Pinned: what Arc sends (its own client id, no
 * secret), the one verification page a code is shown with, a user code in GitHub's shape, GitHub's polling interval
 * held between five seconds and a minute and its codes to fifteen minutes, each of GitHub's error codes read as what
 * it means, and a token answer without a refresh token refused (the app's tokens die in eight hours without one).
 */

const DEVICE = "3584d83530557fdd1f46af8289938c8ef79f9dc5";

function answer(status: number, body: unknown) {
  return vi.fn(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );
}

/** The form a request sent: Arc sends a URLSearchParams body. */
function sentForm(fetchFn: ReturnType<typeof answer>): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(fetchFn.mock.calls[0]?.[1]?.body as URLSearchParams | undefined));
}

const goodCode = {
  device_code: DEVICE,
  user_code: "WDJB-MJHT",
  verification_uri: "https://github.com/login/device",
  expires_in: 900,
  interval: 5,
};

describe("requestCopilotDeviceCode", () => {
  it("asks GitHub with Arc's client id alone and answers the code to show", async () => {
    const fetchFn = answer(200, goodCode);
    const result = await requestCopilotDeviceCode({ fetchFn });
    expect(fetchFn.mock.calls[0]?.[0]).toBe(GITHUB_DEVICE_CODE_URL);
    expect(sentForm(fetchFn)).toEqual({ client_id: COPILOT_OAUTH_CLIENT_ID });
    expect(fetchFn.mock.calls[0]?.[1]?.redirect).toBe("error");
    expect(result).toEqual({
      ok: true,
      code: {
        deviceCode: DEVICE,
        userCode: "WDJB-MJHT",
        verificationUri: "https://github.com/login/device",
        expiresInMs: 900_000,
        intervalMs: 5_000,
      },
    });
  });

  it("refuses an answer that sends the person to any page but GitHub's own", async () => {
    for (const verification_uri of [
      "https://github.com.evil.example/login/device",
      "http://github.com/login/device",
      "https://evil.example/?u=https://github.com/login/device",
      "https://github.com/login/device/../oauth",
    ]) {
      const result = await requestCopilotDeviceCode({ fetchFn: answer(200, { ...goodCode, verification_uri }) });
      expect(result).toEqual({ ok: false, message: "GitHub's answer named a page other than github.com/login/device" });
    }
  });

  it("refuses a user code or device code not in GitHub's shape", async () => {
    for (const body of [
      { ...goodCode, user_code: "<script>" },
      { ...goodCode, user_code: "WDJB MJHT" },
      { ...goodCode, device_code: "" },
      { ...goodCode, device_code: "a\r\nb" },
    ]) {
      expect(await requestCopilotDeviceCode({ fetchFn: answer(200, body) })).toEqual({
        ok: false,
        message: "GitHub's answer was not a sign-in code",
      });
    }
  });

  it("holds the interval between five seconds and a minute, and a code to fifteen minutes", async () => {
    const fast = await requestCopilotDeviceCode({
      fetchFn: answer(200, { ...goodCode, interval: 0.01, expires_in: 86_400 }),
    });
    expect(fast.ok && fast.code).toMatchObject({ intervalMs: 5_000, expiresInMs: 900_000 });
    const slow = await requestCopilotDeviceCode({ fetchFn: answer(200, { ...goodCode, interval: 3_600 }) });
    expect(slow.ok && slow.code).toMatchObject({ intervalMs: 60_000 });
  });

  it("names GitHub's refusal by its code, and an unreachable GitHub by the error's class alone", async () => {
    expect(await requestCopilotDeviceCode({ fetchFn: answer(400, { error: "device_flow_disabled" }) })).toEqual({
      ok: false,
      message: "GitHub did not start a sign-in (device_flow_disabled)",
    });
    const fetchFn = vi.fn(async () => {
      throw new TypeError("fetch failed: secret-looking detail");
    });
    const result = await requestCopilotDeviceCode({ fetchFn });
    expect(result).toEqual({ ok: false, message: "GitHub could not be reached (TypeError)" });
  });
});

describe("pollCopilotDeviceToken", () => {
  it("sends Arc's client id, the device code and the device grant, and nothing else", async () => {
    const fetchFn = answer(200, { error: "authorization_pending" });
    expect(await pollCopilotDeviceToken({ deviceCode: DEVICE, fetchFn })).toEqual({ status: "pending" });
    expect(fetchFn.mock.calls[0]?.[0]).toBe(GITHUB_OAUTH_TOKEN_URL);
    expect(sentForm(fetchFn)).toEqual({
      client_id: COPILOT_OAUTH_CLIENT_ID,
      device_code: DEVICE,
      grant_type: DEVICE_GRANT_TYPE,
    });
  });

  it("reads each of GitHub's answers as what it means", async () => {
    const cases: Array<[unknown, unknown]> = [
      [{ error: "slow_down", interval: 10 }, { status: "slow_down" }],
      [{ error: "access_denied" }, { status: "denied", code: "access_denied" }],
      [{ error: "expired_token" }, { status: "expired", code: "expired_token" }],
      // A device code GitHub never issued, or issued to another app: the sign-in ends.
      [{ error: "incorrect_device_code" }, { status: "failed", code: "incorrect_device_code" }],
      [{ error: "incorrect_client_credentials" }, { status: "failed", code: "incorrect_client_credentials" }],
      [{ error: "device_flow_disabled" }, { status: "failed", code: "device_flow_disabled" }],
    ];
    for (const [body, expected] of cases) {
      expect(await pollCopilotDeviceToken({ deviceCode: DEVICE, fetchFn: answer(200, body) })).toEqual(expected);
    }
  });

  it("answers the tokens with their expiry five minutes early, as a refresh stores it, and refuses a token answer with no refresh token", async () => {
    const now = () => 1_000_000;
    const done = await pollCopilotDeviceToken({
      deviceCode: DEVICE,
      now,
      fetchFn: answer(200, { access_token: "ghu_access", refresh_token: "ghr_refresh", expires_in: 28_800 }), // secret-scan-ok: fake token shapes
    });
    expect(done).toEqual({
      status: "done",
      // The expiry five minutes before GitHub's, as every refresh stores it, so no request goes out on a token in its
      // last seconds (lane O's live check on a staging instance, 23 Nov 2026: the first sign-in stored GitHub's exact expiry).
      tokens: { access: "ghu_access", refresh: "ghr_refresh", expires: 1_000_000 + 28_800_000 - 300_000 }, // secret-scan-ok: fake token shapes
    });
    const noRefresh = await pollCopilotDeviceToken({
      deviceCode: DEVICE,
      fetchFn: answer(200, { access_token: "ghu_access", expires_in: 28_800 }), // secret-scan-ok: fake token shape
    });
    expect(noRefresh).toEqual({ status: "failed", code: "no_refresh_token" });
    const unsafe = await pollCopilotDeviceToken({
      deviceCode: DEVICE,
      fetchFn: answer(200, { access_token: "ghu_a\r\nX: y", refresh_token: "ghr_refresh", expires_in: 28_800 }), // secret-scan-ok: fake token shapes
    });
    expect(unsafe).toEqual({ status: "failed", code: "incomplete_answer_200" });
  });

  it("reads an unreachable GitHub as still waiting, to ask again at the next interval", async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await pollCopilotDeviceToken({ deviceCode: DEVICE, fetchFn })).toEqual({ status: "pending" });
  });
});
