import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { approveDevicePairing, getPairedDevice, requestDevicePairing } from "../../infra/device-pairing.js";
import { listLiveActivityRegistrations, registerLiveActivityToken } from "../../infra/push-live-activities.js";
import {
  listPushRegistrations,
  registerPushToken,
  registerVoipTokenWithRefKey,
  removePushRegistrationsForDevices,
  setApnsPreviewForDevice,
  unregisterPushToken,
} from "../../infra/push-registrations.js";
import {
  listVoipTokens,
  registerVoipToken,
  setVoipPreviewForDevice,
  unregisterVoipToken,
} from "../../infra/push-voip-tokens.js";
import type { IncomingCalls } from "../../push/incoming-call.js";
import type { PushService, PushTestResult } from "../../push/service.js";
import { authorizeOperatorScopesForMethod, resolveRequiredOperatorScopeForMethod } from "../method-scopes.js";
import { ErrorCodes } from "../protocol/index.js";
import { isRoleAuthorizedForMethod } from "../role-policy.js";
import { createPushRegistrationHandlers, type PushRegistrationHandlerDeps } from "./push-registrations.js";

/**
 * The real handlers over the real stores in a temporary state folder: only
 * "who is signed in on this device" and the notification service are stand-ins.
 * That the three methods are in the hello frame's `features.methods` is pinned
 * with every other method's, in `server-methods-list.test.ts`.
 */

const APNS_TOKEN = "ab".repeat(32);
const FCM_TOKEN = `cXyZ:APA91b${"Q".repeat(120)}`; // secret-scan-ok: a made-up value for the test
const METHODS = ["push.register", "push.unregister", "push.selfTest", "push.declineCall"] as const;

type Answer = { ok: boolean; payload?: unknown; error?: { code: string; message: string } };

let baseDir = "";
let usersByDevice: Record<string, string> = {};
let sendTest = vi.fn<PushService["sendTest"]>();
let serviceRunning = true;
let ring = vi.fn<IncomingCalls["ring"]>();
let declined = vi.fn<IncomingCalls["declined"]>();
let callsRunning = true;
const info = vi.fn<(message: string) => void>();

function handlers() {
  const deps: PushRegistrationHandlerDeps = {
    isPaired: async (deviceId) => (await getPairedDevice(deviceId, baseDir)) !== null,
    userIdOf: async (deviceId) => usersByDevice[deviceId] ?? null,
    register: async (params) => await registerPushToken({ ...params, baseDir }),
    registerLiveActivity: async (params) => await registerLiveActivityToken({ ...params, baseDir }),
    unregister: async (params) => await unregisterPushToken({ ...params, baseDir }),
    registerVoip: async (params) => await registerVoipToken({ ...params, baseDir }),
    registerVoipWithKey: async (params) => await registerVoipTokenWithRefKey({ ...params, baseDir }),
    unregisterVoip: async (params) => await unregisterVoipToken({ ...params, baseDir }),
    setApnsPreview: async (params) => await setApnsPreviewForDevice({ ...params, baseDir }),
    setVoipPreview: async (params) => await setVoipPreviewForDevice({ ...params, baseDir }),
    pushService: () => (serviceRunning ? ({ sendTest } as unknown as PushService) : null),
    incomingCalls: () => (callsRunning ? { ring, declined } : null),
  };
  return createPushRegistrationHandlers(deps);
}

async function call(
  method: (typeof METHODS)[number],
  params: unknown,
  deviceId?: string,
  internal?: { platformToken: { subject: string } },
): Promise<Answer> {
  let answer: Answer | undefined;
  const handler = handlers()[method] as unknown as (options: unknown) => Promise<void>;
  await handler({
    params,
    client:
      deviceId === undefined
        ? { connect: { role: "operator" } }
        : { connect: { role: "operator", device: { id: deviceId } }, ...(internal ? { internal } : {}) },
    context: { logGateway: { info } },
    respond: (ok: boolean, payload?: unknown, error?: Answer["error"]) => {
      answer = { ok, payload, error };
    },
  });
  if (!answer) {
    throw new Error(`${method} did not answer`);
  }
  return answer;
}

async function pair(deviceId: string): Promise<void> {
  const request = await requestDevicePairing(
    { deviceId, publicKey: `public-key-${deviceId}`, role: "operator", scopes: ["operator.write"] },
    baseDir,
  );
  await approveDevicePairing(request.request.requestId, baseDir);
}

const iosRegistration = { token: APNS_TOKEN, kind: "apns", appId: "playerone.sidekick" };

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "player-one-push-handlers-"));
  usersByDevice = { "sams-phone": "sam" };
  sendTest = vi.fn<PushService["sendTest"]>(async () => []);
  serviceRunning = true;
  ring = vi.fn<IncomingCalls["ring"]>(async () => ({
    ok: true as const,
    callId: "call-1",
    rung: 1,
    phones: 1,
    reasonWritten: true,
  }));
  declined = vi.fn<IncomingCalls["declined"]>(async () => true);
  callsRunning = true;
  info.mockClear();
  await pair("sams-phone");
});

describe("who may call the push methods", () => {
  it.each(METHODS)("%s needs the operator role and the write scope", (method) => {
    expect(isRoleAuthorizedForMethod("operator", method)).toBe(true);
    expect(isRoleAuthorizedForMethod("node", method)).toBe(false);
    expect(resolveRequiredOperatorScopeForMethod(method)).toBe("operator.write");
    expect(authorizeOperatorScopesForMethod(method, ["operator.write"])).toEqual({ allowed: true });
    expect(authorizeOperatorScopesForMethod(method, ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
  });
});

describe("push.register", () => {
  it("binds the token to the calling connection's paired device and its person", async () => {
    const answer = await call(
      "push.register",
      { ...iosRegistration, deviceName: "Sam's iPhone", locale: "en-GB" },
      "sams-phone",
    );

    const [stored] = await listPushRegistrations(baseDir);
    // The phone is handed the key its notifications name their chat under, and it is the row's own.
    expect(answer).toEqual({ ok: true, payload: { registered: true, refKey: stored?.refKey }, error: undefined });
    expect(stored?.refKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await listPushRegistrations(baseDir)).toEqual([
      expect.objectContaining({
        deviceId: "sams-phone",
        userId: "sam",
        token: APNS_TOKEN,
        kind: "apns",
        appId: "playerone.sidekick",
        deviceName: "Sam's iPhone",
        locale: "en-GB",
        preview: false,
      }),
    ]);
  });

  it("binds a phone signed in to the platform to the person its instance token named", async () => {
    const answer = await call("push.register", iosRegistration, "sams-phone", {
      platformToken: { subject: "platform-person" },
    });
    expect(answer.ok).toBe(true);
    expect(await listPushRegistrations(baseDir)).toEqual([
      expect.objectContaining({ deviceId: "sams-phone", userId: "platform-person" }),
    ]);
  });

  it("registering the same token again updates it: one row, with the new preview choice", async () => {
    await call("push.register", iosRegistration, "sams-phone");
    const again = await call("push.register", { ...iosRegistration, preview: true }, "sams-phone");
    expect(again.ok).toBe(true);
    const rows = await listPushRegistrations(baseDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.preview).toBe(true);
  });

  it("stores an APNs token lower-cased and an FCM token exactly", async () => {
    await pair("alexs-phone");
    await call("push.register", { ...iosRegistration, token: APNS_TOKEN.toUpperCase() }, "sams-phone"); // secret-scan-ok: a made-up value for the test
    await call("push.register", { token: FCM_TOKEN, kind: "fcm", appId: "playerone.sidekick" }, "alexs-phone");
    expect((await listPushRegistrations(baseDir)).map((row) => row.token)).toEqual([APNS_TOKEN, FCM_TOKEN]);
  });

  it("the one app id takes an Apple token and an Android token alike", async () => {
    await pair("alexs-phone");
    expect((await call("push.register", iosRegistration, "sams-phone")).ok).toBe(true);
    const android = { token: FCM_TOKEN, kind: "fcm", appId: "playerone.sidekick" };
    expect((await call("push.register", android, "alexs-phone")).ok).toBe(true);
    const appIds = (await listPushRegistrations(baseDir)).map((row) => row.appId);
    expect(appIds).toEqual(["playerone.sidekick", "playerone.sidekick"]);
  });

  it("a device whose person the instance cannot name still registers", async () => {
    await pair("a-tablet");
    expect((await call("push.register", iosRegistration, "a-tablet")).ok).toBe(true);
    expect((await listPushRegistrations(baseDir))[0]).toMatchObject({ deviceId: "a-tablet", userId: null });
  });

  it("keeps the phone's platform device id, for the relay to check the device by", async () => {
    await call("push.register", { ...iosRegistration, platformDeviceId: "dev_7Hq2" }, "sams-phone");
    expect((await listPushRegistrations(baseDir))[0]?.platformDeviceId).toBe("dev_7Hq2");
    // Registering again without one says the phone has none now.
    await call("push.register", iosRegistration, "sams-phone");
    expect((await listPushRegistrations(baseDir))[0]).not.toHaveProperty("platformDeviceId");
  });

  it("succeeds though nothing can be sent: the answer does not depend on a provider", async () => {
    serviceRunning = false;
    expect(await call("push.register", iosRegistration, "sams-phone")).toMatchObject({
      ok: true,
      payload: { registered: true },
    });
  });

  it("logs the registration without the token", async () => {
    await call("push.register", iosRegistration, "sams-phone");
    expect(info).toHaveBeenCalledWith(
      "push token registered device=sams-phone kind=apns appId=playerone.sidekick preview=no user=known",
    );
    expect(JSON.stringify(info.mock.calls)).not.toContain(APNS_TOKEN);
  });

  it.each([
    ["no token", { kind: "apns", appId: "playerone.sidekick" }],
    ["an empty token", { ...iosRegistration, token: "" }],
    ["a token that is not a string", { ...iosRegistration, token: 42 }],
    ["an oversized token", { ...iosRegistration, token: "a".repeat(4097) }],
    ["an unknown kind", { ...iosRegistration, kind: "webpush" }],
    ["an app that is not one of ours", { ...iosRegistration, appId: "com.example.other" }],
    ["an app id that differs only by case", { ...iosRegistration, appId: "PlayerOne.Sidekick" }],
    ["a property that is not in the contract", { ...iosRegistration, deviceId: "somebody-elses-phone" }],
    ["a preview that is not a boolean", { ...iosRegistration, preview: "yes" }],
    ["an oversized device name", { ...iosRegistration, deviceName: "n".repeat(257) }],
    ["an oversized platform device id", { ...iosRegistration, platformDeviceId: "d".repeat(129) }],
    ["a platform device id with a space in it", { ...iosRegistration, platformDeviceId: "dev 1" }],
    ["no params at all", undefined],
  ])("refuses %s, and stores nothing", async (_name, params) => {
    const answer = await call("push.register", params, "sams-phone");
    expect(answer.ok).toBe(false);
    expect(answer.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it.each([
    ["an APNs token that is not hex", { ...iosRegistration, token: "z".repeat(64) }, "not an APNs device token"],
    [
      "an FCM token with a line break in it",
      { token: `${"a".repeat(40)}\r\nx: 1`, kind: "fcm", appId: "playerone.sidekick" },
      "not an FCM registration token",
    ],
  ])("refuses %s and says why", async (_name, params, why) => {
    const answer = await call("push.register", params, "sams-phone");
    expect(answer.ok).toBe(false);
    expect(answer.error?.message).toContain(why);
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it.each([
    ["a connection with no device", undefined],
    ["a device that is not paired here", "a-stranger"],
    ["a blank device id", "   "],
  ])("refuses %s: there is no paired device to bind the token to", async (_name, deviceId) => {
    const answer = await call("push.register", iosRegistration, deviceId);
    expect(answer).toMatchObject({ ok: false, error: { code: ErrorCodes.INVALID_REQUEST } });
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });
});

describe("push.unregister", () => {
  it("drops the caller's token and says so", async () => {
    await call("push.register", iosRegistration, "sams-phone");
    expect(await call("push.unregister", { token: APNS_TOKEN }, "sams-phone")).toMatchObject({
      ok: true,
      payload: { unregistered: true },
    });
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it("finds an APNs token whatever case the phone sends it in", async () => {
    await call("push.register", iosRegistration, "sams-phone");
    const upper = { token: APNS_TOKEN.toUpperCase() }; // secret-scan-ok: a made-up value for the test
    expect((await call("push.unregister", upper, "sams-phone")).payload).toEqual({ unregistered: true });
  });

  it("answers false for a token the caller does not hold, and leaves another phone's alone", async () => {
    await pair("alexs-phone");
    await call("push.register", iosRegistration, "sams-phone");
    expect((await call("push.unregister", { token: APNS_TOKEN }, "alexs-phone")).payload).toEqual({
      unregistered: false,
    });
    expect((await call("push.unregister", { token: "never-registered" }, "sams-phone")).payload).toEqual({
      unregistered: false,
    });
    expect(await listPushRegistrations(baseDir)).toHaveLength(1);
  });

  it.each([
    ["no token", {}],
    ["an empty token", { token: "" }],
    ["a device id beside the token", { token: APNS_TOKEN, deviceId: "sams-phone" }],
  ])("refuses %s", async (_name, params) => {
    expect((await call("push.unregister", params, "sams-phone")).error?.code).toBe(ErrorCodes.INVALID_REQUEST);
  });

  it("refuses a connection that is not a paired device", async () => {
    expect((await call("push.unregister", { token: APNS_TOKEN }, "a-stranger")).ok).toBe(false);
  });
});

describe("push.register with liveActivity", () => {
  const activityToken = "cd".repeat(40); // secret-scan-ok: a made-up value for the test
  const startToken = "ef".repeat(40); // secret-scan-ok: a made-up value for the test
  const forRun = (chatId: string, token?: string) => ({
    ...iosRegistration,
    token: token ?? activityToken, // secret-scan-ok: a made-up value for the test
    liveActivity: { chatId, accountId: "acct-1" },
  });

  it("keeps an activity's token apart from the phone's own, bound to the device, its chat and the preview choice", async () => {
    const answer = await call("push.register", { ...forRun("agent:main:aa:1"), preview: true }, "sams-phone");
    expect(answer).toMatchObject({ ok: true, payload: { registered: true } });
    expect(await listPushRegistrations(baseDir)).toEqual([]);
    expect(await listLiveActivityRegistrations({ baseDir })).toEqual([
      expect.objectContaining({
        deviceId: "sams-phone",
        userId: "sam",
        token: activityToken, // secret-scan-ok: a made-up value for the test
        kind: "apns",
        chatId: "agent:main:aa:1",
        accountId: "acct-1",
        preview: true,
      }),
    ]);
  });

  it("binds an activity of a phone signed in to the platform to the person its instance token named", async () => {
    await call("push.register", forRun("agent:main:aa:1"), "sams-phone", {
      platformToken: { subject: "platform-person" },
    });
    expect(await listLiveActivityRegistrations({ baseDir })).toEqual([
      expect.objectContaining({ deviceId: "sams-phone", userId: "platform-person" }),
    ]);
  });

  it("answers the phone's own refKey and keeps its platform device on the activity", async () => {
    const phone = await call("push.register", { ...iosRegistration, platformDeviceId: "dev_7Hq2" }, "sams-phone");
    const phoneKey = (phone.payload as { refKey: string }).refKey;
    const answer = await call("push.register", forRun("agent:main:aa:1"), "sams-phone");
    expect(answer).toEqual({ ok: true, payload: { registered: true, refKey: phoneKey }, error: undefined });
    expect(await listLiveActivityRegistrations({ baseDir })).toEqual([
      expect.objectContaining({ refKey: phoneKey, platformDeviceId: "dev_7Hq2" }),
    ]);
    // The log names neither the token nor the chat.
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).not.toContain(activityToken);
    expect(logged).not.toContain("agent:main:aa:1");
  });

  it("holds one token per chat, and one push-to-start token, each replaced by a new one", async () => {
    await call("push.register", forRun("agent:main:aa:1"), "sams-phone");
    await call("push.register", forRun("agent:main:aa:1", "12".repeat(40)), "sams-phone");
    await call("push.register", forRun("agent:main:aa:2", "34".repeat(40)), "sams-phone");
    await call("push.register", { ...iosRegistration, token: startToken, liveActivity: {} }, "sams-phone");
    await call("push.register", { ...iosRegistration, token: "56".repeat(40), liveActivity: {} }, "sams-phone");
    const rows = await listLiveActivityRegistrations({ baseDir });
    expect(rows.map((row) => [row.chatId ?? "start", row.token])).toEqual([
      ["agent:main:aa:1", "12".repeat(40)],
      ["agent:main:aa:2", "34".repeat(40)],
      ["start", "56".repeat(40)],
    ]);
  });

  it("refuses an Android token: a Live Activity is an iPhone's", async () => {
    const answer = await call(
      "push.register",
      { token: FCM_TOKEN, kind: "fcm", appId: "playerone.sidekick", liveActivity: { chatId: "agent:main:aa:1" } },
      "sams-phone",
    );
    expect(answer).toMatchObject({ ok: false, error: { code: ErrorCodes.INVALID_REQUEST } });
    expect(await listLiveActivityRegistrations({ baseDir })).toEqual([]);
  });

  it.each([
    ["an unknown field", { chatId: "agent:main:aa:1", runId: "r1" }],
    ["an empty chat", { chatId: "" }],
  ])("refuses %s in liveActivity", async (_name, liveActivity) => {
    const answer = await call(
      "push.register",
      { ...iosRegistration, token: activityToken, liveActivity }, // secret-scan-ok: a made-up value for the test
      "sams-phone",
    );
    expect(answer.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
  });

  it("logs neither the token nor the chat", async () => {
    await call("push.register", forRun("agent:main:secret-words:1"), "sams-phone");
    const logged = info.mock.calls.map(([line]) => line).join("\n");
    expect(logged).toContain("live activity token registered device=sams-phone kind=apns for=run");
    expect(logged).not.toContain(activityToken);
    expect(logged).not.toContain("secret-words");
  });

  it("push.unregister takes an activity's token back, only for the device that holds it", async () => {
    await pair("alexs-phone");
    await call("push.register", forRun("agent:main:aa:1"), "sams-phone");
    const exact = { token: activityToken }; // secret-scan-ok: a made-up value for the test
    const upper = { token: activityToken.toUpperCase() }; // secret-scan-ok: a made-up value for the test
    expect((await call("push.unregister", exact, "alexs-phone")).payload).toEqual({ unregistered: false });
    expect((await call("push.unregister", upper, "sams-phone")).payload).toEqual({ unregistered: true });
    expect(await listLiveActivityRegistrations({ baseDir })).toEqual([]);
  });

  it("a device that goes takes its activities' tokens with it", async () => {
    await call("push.register", forRun("agent:main:aa:1"), "sams-phone");
    await call("push.register", { ...iosRegistration, token: startToken, liveActivity: {} }, "sams-phone");
    await removePushRegistrationsForDevices(["sams-phone"], baseDir);
    expect(await listLiveActivityRegistrations({ baseDir })).toEqual([]);
  });
});

describe("push.selfTest", () => {
  it("tests the calling device's own phone and answers what the providers said", async () => {
    const results: PushTestResult[] = [{ kind: "apns", appId: "playerone.sidekick", ok: true, transport: "direct" }];
    sendTest.mockResolvedValue(results);
    expect(await call("push.selfTest", {}, "sams-phone")).toEqual({ ok: true, payload: { results }, error: undefined });
    expect(sendTest).toHaveBeenCalledWith("sams-phone");
  });

  it("takes no device id: a caller cannot make another phone ring", async () => {
    const answer = await call("push.selfTest", { deviceId: "alexs-phone" }, "sams-phone");
    expect(answer.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(sendTest).not.toHaveBeenCalled();
  });

  it("refuses a connection that is not a paired device", async () => {
    expect((await call("push.selfTest", {}, "a-stranger")).ok).toBe(false);
    expect(sendTest).not.toHaveBeenCalled();
  });

  it("says the notifications are not running when the gateway started none", async () => {
    serviceRunning = false;
    expect((await call("push.selfTest", {}, "sams-phone")).error?.code).toBe(ErrorCodes.UNAVAILABLE);
  });
});

describe("push.register with voip", () => {
  it("keeps an iPhone's VoIP token apart from its own token, and push.unregister takes it back", async () => {
    await call("push.register", iosRegistration, "sams-phone");
    const voip = "cd".repeat(32);
    const answer = await call(
      "push.register",
      { token: voip.toUpperCase(), kind: "apns-sandbox", appId: "playerone.sidekick", preview: true, voip: true }, // secret-scan-ok: a made-up value for the test
      "sams-phone",
    );
    expect(answer).toEqual({ ok: true, payload: { registered: true }, error: undefined });
    expect((await listPushRegistrations(baseDir)).map((row) => row.token)).toEqual([APNS_TOKEN]);
    expect(await listVoipTokens(baseDir)).toEqual([
      expect.objectContaining({
        deviceId: "sams-phone",
        userId: "sam",
        token: voip,
        kind: "apns-sandbox",
        preview: true,
      }),
    ]);
    // Never the token in the log.
    expect(info.mock.calls.flat().join(" ")).not.toContain(voip);

    const taken = await call("push.unregister", { token: voip.toUpperCase() }, "sams-phone"); // secret-scan-ok: a made-up value
    expect(taken).toEqual({
      ok: true,
      payload: { unregistered: true },
      error: undefined,
    });
    expect(await listVoipTokens(baseDir)).toEqual([]);
    expect(await listPushRegistrations(baseDir)).toHaveLength(1);
  });

  it("keeps one preview choice per iPhone: registering either token sets it on the other", async () => {
    const voip = "cd".repeat(32); // secret-scan-ok: a made-up value for the test
    const voipRegistration = { token: voip, kind: "apns", appId: "playerone.sidekick", voip: true };
    await call("push.register", { ...iosRegistration, preview: true }, "sams-phone");
    await call("push.register", { ...voipRegistration, preview: true }, "sams-phone");
    expect((await listVoipTokens(baseDir))[0]?.preview).toBe(true);

    // Previews off through the phone's own token only: the VoIP token follows.
    await call("push.register", { ...iosRegistration, preview: false }, "sams-phone");
    expect((await listPushRegistrations(baseDir))[0]?.preview).toBe(false);
    expect((await listVoipTokens(baseDir))[0]?.preview).toBe(false);

    // On through the VoIP token: the phone's own token follows.
    await call("push.register", { ...voipRegistration, preview: true }, "sams-phone");
    expect((await listPushRegistrations(baseDir))[0]?.preview).toBe(true);

    // Off through the VoIP token, the flag left out: both off.
    await call("push.register", voipRegistration, "sams-phone");
    expect((await listPushRegistrations(baseDir))[0]?.preview).toBe(false);
    expect((await listVoipTokens(baseDir))[0]?.preview).toBe(false);
  });

  it("never touches an Android phone's preview from a VoIP registration", async () => {
    await call(
      "push.register",
      { token: FCM_TOKEN, kind: "fcm", appId: "playerone.sidekick", preview: true },
      "sams-phone",
    );
    await call(
      "push.register",
      { token: "cd".repeat(32), kind: "apns", appId: "playerone.sidekick", voip: true }, // secret-scan-ok: a made-up value for the test
      "sams-phone",
    );
    expect((await listPushRegistrations(baseDir))[0]?.preview).toBe(true);
  });

  it("push.unregister drops the token from every store that holds it", async () => {
    // The same token in both files (a phone that once sent its VoIP token as its own).
    await call("push.register", iosRegistration, "sams-phone");
    await call("push.register", { ...iosRegistration, voip: true }, "sams-phone");
    expect(await call("push.unregister", { token: APNS_TOKEN }, "sams-phone")).toMatchObject({
      payload: { unregistered: true },
    });
    expect(await listPushRegistrations(baseDir)).toEqual([]);
    expect(await listVoipTokens(baseDir)).toEqual([]);
  });

  it("refuses a VoIP flag on an FCM token", async () => {
    const answer = await call(
      "push.register",
      { token: FCM_TOKEN, kind: "fcm", appId: "playerone.sidekick", voip: true },
      "sams-phone",
    );
    expect(answer.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(await listVoipTokens(baseDir)).toEqual([]);
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it("refuses voip and liveActivity on the same token", async () => {
    const answer = await call(
      "push.register",
      { token: APNS_TOKEN, kind: "apns", appId: "playerone.sidekick", voip: true, liveActivity: {} },
      "sams-phone",
    );
    expect(answer.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(await listVoipTokens(baseDir)).toEqual([]);
    expect(await listLiveActivityRegistrations({ baseDir })).toEqual([]);
  });
});

describe("push.register with voip and callKey", () => {
  const voip = "cd".repeat(32); // secret-scan-ok: a made-up value for the test
  const voipRegistration = { token: voip, kind: "apns", appId: "playerone.sidekick", voip: true };
  const refKeyOf = (answer: Answer) => (answer.payload as { refKey?: string }).refKey;

  it("answers the phone's key only to an app that asked for it, and keeps it on the call row", async () => {
    const plain = await call("push.register", voipRegistration, "sams-phone");
    expect(plain.payload).toEqual({ registered: true });
    const asked = await call("push.register", { ...voipRegistration, callKey: true }, "sams-phone");
    expect(asked.ok).toBe(true);
    expect(refKeyOf(asked)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await listVoipTokens(baseDir))[0]?.refKey).toBe(refKeyOf(asked));
    // The app stops asking: no key in the answer, none on the row.
    expect((await call("push.register", voipRegistration, "sams-phone")).payload).toEqual({ registered: true });
    expect((await listVoipTokens(baseDir))[0]?.refKey).toBeUndefined();
  });

  it("answers the same key as the phone's own registration, before and after it", async () => {
    const early = await call("push.register", iosRegistration, "sams-phone");
    const asked = await call("push.register", { ...voipRegistration, callKey: true }, "sams-phone");
    expect(refKeyOf(asked)).toBe(refKeyOf(early));
    expect(refKeyOf(await call("push.register", iosRegistration, "sams-phone"))).toBe(refKeyOf(asked));
    // A call-only phone that turns notifications on later gets the key it already holds.
    await call("push.unregister", { token: APNS_TOKEN }, "sams-phone");
    expect(await listPushRegistrations(baseDir)).toEqual([]);
    expect(refKeyOf(await call("push.register", iosRegistration, "sams-phone"))).toBe(refKeyOf(asked));
  });

  it.each([true, false])("both at once, in either order, answer one key (call first: %s)", async (callFirst) => {
    const ordinary = async () => await call("push.register", iosRegistration, "sams-phone");
    const asking = async () => await call("push.register", { ...voipRegistration, callKey: true }, "sams-phone");
    const answers = await Promise.all(callFirst ? [asking(), ordinary()] : [ordinary(), asking()]);
    expect(refKeyOf(answers[0])).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(refKeyOf(answers[0])).toBe(refKeyOf(answers[1]));
  });

  it.each([
    ["an ordinary token", iosRegistration],
    ["a Live Activity token", { ...iosRegistration, liveActivity: {} }],
    ["an FCM token", { token: FCM_TOKEN, kind: "fcm", appId: "playerone.sidekick" }],
  ])("refuses callKey on %s", async (_name, registration) => {
    const answer = await call("push.register", { ...registration, callKey: true }, "sams-phone");
    expect(answer.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(await listPushRegistrations(baseDir)).toEqual([]);
    expect(await listVoipTokens(baseDir)).toEqual([]);
    expect(await listLiveActivityRegistrations({ baseDir })).toEqual([]);
  });
});

describe("push.declineCall", () => {
  it("hands the decline or the missed ring to the ringer", async () => {
    expect(
      await call("push.declineCall", { chatId: "agent:main:main", callId: "call-1", missed: true }, "sams-phone"),
    ).toEqual({ ok: true, payload: { recorded: true }, error: undefined });
    // With the calling device, so only a phone the call rang can say so.
    expect(declined).toHaveBeenCalledWith({
      chatId: "agent:main:main",
      callId: "call-1",
      missed: true,
      deviceId: "sams-phone",
    });
  });

  it("refuses a connection that is not a paired device, and a call with no id", async () => {
    expect((await call("push.declineCall", { chatId: "agent:main:main", callId: "c" }, "a-stranger")).ok).toBe(false);
    expect((await call("push.declineCall", { chatId: "agent:main:main" }, "sams-phone")).error?.code).toBe(
      ErrorCodes.INVALID_REQUEST,
    );
    expect(declined).not.toHaveBeenCalled();
  });
});

describe("no method rings", () => {
  it("push.ringUser is gone: ringing is only the phone channel's, for an Urgent item the operator's mode routes", () => {
    const all = handlers();
    expect(Object.keys(all).toSorted()).toEqual([...METHODS].toSorted());
    expect(all).not.toHaveProperty("push.ringUser");
    expect(ring).not.toHaveBeenCalled();
  });
});
