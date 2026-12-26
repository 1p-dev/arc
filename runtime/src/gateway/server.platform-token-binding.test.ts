import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { WebSocket } from "ws";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { getPairedDevice, removePairedDevice, verifyDeviceToken } from "../infra/device-pairing.js";
import { listSystemPresence } from "../infra/system-presence.js";
import { setProcessPlatformTokenVerifier } from "./platform-token-process.js";
import type { PlatformTokenVerdict } from "./platform-token.js";
import {
  claims,
  closed,
  connectPhone,
  hosted,
  identityPath,
  openWs,
  pairOldWay,
  PHONE_SCOPES,
  verdicts,
} from "./platform-token.test-helpers.js";
import { peekProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import { installGatewayTestHooks, startServerWithClient } from "./test-helpers.js";

/**
 * Where a platform connect binds its record, and what a connect that does not go through leaves behind (PR 635, second
 * re-review): every check, then pairing only on an open socket, then the binding, and only once it is written the
 * device token, the last-connected stamp, presence, registration and hello-ok. Each kind of device (a new key, a phone
 * paired the old way, a phone already bound with another live connection) meets each way the binding can end (written,
 * bound elsewhere, record gone, the check unavailable, an exception, the renewal key's revocation failing, the socket
 * closing while the token is checked, while pairing or while the binding is written). Each case reads the record in
 * `devices/paired.json`, presence, and which device tokens still work.
 *
 * The binding, the pairing approval and the renewal key's revocation are the real ones, wrapped so a case can make one
 * wait, fail or answer otherwise.
 */

type BindParams = Parameters<typeof import("../infra/platform-device-binding.js").bindPairedDeviceToPlatform>[0];
type BindResult = Awaited<ReturnType<typeof import("../infra/platform-device-binding.js").bindPairedDeviceToPlatform>>;

const hooks = vi.hoisted(() => ({
  bind: undefined as undefined | ((params: BindParams, real: () => Promise<BindResult>) => Promise<BindResult>),
  approve: undefined as undefined | (() => Promise<void>),
  /** Runs before a device token is handed out, the first step after the binding is written. */
  afterBinding: undefined as undefined | (() => Promise<void>),
  revokeRenewalKey: undefined as undefined | (() => Promise<void>),
  /** The last real pairing approval, so a case can wait for what it wrote. */
  approved: undefined as undefined | Promise<unknown>,
}));

vi.mock("../infra/platform-device-binding.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/platform-device-binding.js")>();
  return {
    ...actual,
    bindPairedDeviceToPlatform: (params: BindParams) => {
      const real = () => actual.bindPairedDeviceToPlatform(params);
      return hooks.bind ? hooks.bind(params, real) : real();
    },
  };
});

vi.mock("../infra/device-pairing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/device-pairing.js")>();
  return {
    ...actual,
    approveDevicePairing: async (...args: Parameters<typeof actual.approveDevicePairing>) => {
      await hooks.approve?.();
      hooks.approved = (actual.approveDevicePairing as (...a: unknown[]) => Promise<unknown>)(...args);
      return await hooks.approved;
    },
    ensureDeviceToken: async (...args: Parameters<typeof actual.ensureDeviceToken>) => {
      await hooks.afterBinding?.();
      return await actual.ensureDeviceToken(...args);
    },
  };
});

vi.mock("./device-companion-keys.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./device-companion-keys.js")>();
  return {
    ...actual,
    revokeCompanionKeysForRemovedDevice: async (deviceId: string) => {
      await hooks.revokeRenewalKey?.();
      return await actual.revokeCompanionKeysForRemovedDevice(deviceId);
    },
  };
});

installGatewayTestHooks({ scope: "suite" });

function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** Whether a device token still opens what it opened: checked against the record, for the role and scopes it carries. */
async function tokenWorks(deviceId: string, token: string): Promise<boolean> {
  return (await verifyDeviceToken({ deviceId, token, role: "operator", scopes: PHONE_SCOPES })).ok;
}

function presentAsConnected(deviceId: string): boolean {
  return listSystemPresence().some((entry) => entry.deviceId === deviceId && entry.reason === "connect");
}

/** Lets a handshake that has nothing left to show for itself run to its end. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300));
}

describe("binding a platform connect's record before anything else is written for it", () => {
  let started: Awaited<ReturnType<typeof startServerWithClient>>;
  const sockets: WebSocket[] = [];
  async function socket(): Promise<WebSocket> {
    const ws = await openWs(started.port);
    sockets.push(ws);
    return ws;
  }
  let tokenSeq = 0;
  function token(change: Partial<Parameters<typeof claims>[0]> = {}): string {
    tokenSeq += 1;
    const name = `matrix-token-${tokenSeq}`;
    verdicts.set(name, {
      ok: true,
      claims: claims({ subject: `matrix-person-${tokenSeq}`, deviceId: `matrix-device-${tokenSeq}`, ...change }),
    });
    return name;
  }

  beforeEach(async () => {
    started = await startServerWithClient("secret");
    verdicts.clear();
    hosted();
  });
  afterEach(async () => {
    hooks.bind = undefined;
    hooks.approve = undefined;
    hooks.afterBinding = undefined;
    hooks.revokeRenewalKey = undefined;
    hooks.approved = undefined;
    for (const ws of sockets.splice(0)) {
      ws.close();
    }
    setProcessPlatformTokenVerifier(null);
    started.ws.close();
    await started.server.close();
    started.envSnapshot.restore();
  });

  describe("a phone paired the old way", () => {
    /** Refused with `details`, its record as it was, and back in with the device token it already held. */
    async function expectUntouched(
      name: string,
      identity: { deviceId: string },
      deviceToken: string,
      before: Awaited<ReturnType<typeof getPairedDevice>>,
    ) {
      const after = await getPairedDevice(identity.deviceId);
      expect(after?.platformSignIn).toBeUndefined();
      expect(after?.tokens?.operator?.token).toBe(before?.tokens?.operator?.token);
      expect(await tokenWorks(identity.deviceId, deviceToken)).toBe(true);
      expect(presentAsConnected(identity.deviceId)).toBe(false);
      const back = await connectPhone(await socket(), name, { deviceToken });
      expect(back.ok, back.error?.message).toBe(true);
    }

    test("keeps its device token when another key binds the platform device first", async () => {
      const { identity, deviceToken } = await pairOldWay("old-way-elsewhere");
      const before = await getPairedDevice(identity.deviceId);
      hooks.bind = async () => ({ ok: false, reason: "bound-elsewhere", heldBy: "another-key" });
      const res = await connectPhone(await socket(), "old-way-elsewhere", { platformToken: token() });
      expect(res.ok).toBe(false);
      expect(res.error?.details).toEqual({ code: "PLATFORM_TOKEN_INVALID", reason: "device-bound-elsewhere" });
      await expectUntouched("old-way-elsewhere", identity, deviceToken, before);
    });

    test("keeps its device token when its record is gone from under the binding", async () => {
      const { identity, deviceToken } = await pairOldWay("old-way-missing");
      const before = await getPairedDevice(identity.deviceId);
      hooks.bind = async () => ({ ok: false, reason: "missing" });
      const res = await connectPhone(await socket(), "old-way-missing", { platformToken: token() });
      expect(res.ok).toBe(false);
      expect(res.error?.details).toEqual({ code: "PLATFORM_TOKEN_INVALID", reason: "unavailable" });
      await expectUntouched("old-way-missing", identity, deviceToken, before);
    });

    test("keeps its device token when the binding throws", async () => {
      const { identity, deviceToken } = await pairOldWay("old-way-throws");
      const before = await getPairedDevice(identity.deviceId);
      hooks.bind = async () => {
        throw new Error("disk full");
      };
      const res = await connectPhone(await socket(), "old-way-throws", { platformToken: token() });
      expect(res.ok).toBe(false);
      expect(res.error?.details).toEqual({ code: "PLATFORM_TOKEN_INVALID", reason: "unavailable" });
      await expectUntouched("old-way-throws", identity, deviceToken, before);
    });

    test("keeps its device token when the platform's keys cannot be read", async () => {
      const { identity, deviceToken } = await pairOldWay("old-way-unavailable");
      const before = await getPairedDevice(identity.deviceId);
      verdicts.set("unreadable", { ok: false, reason: "unavailable", detail: "JWKSTimeout" });
      const res = await connectPhone(await socket(), "old-way-unavailable", { platformToken: "unreadable" });
      expect(res.ok).toBe(false);
      expect(res.error?.details).toEqual({ code: "PLATFORM_TOKEN_INVALID", reason: "unavailable" });
      await expectUntouched("old-way-unavailable", identity, deviceToken, before);
    });

    test("is left unbound, with its device token, when it gives up while the binding is written", async () => {
      const { identity, deviceToken } = await pairOldWay("old-way-gives-up");
      const before = await getPairedDevice(identity.deviceId);
      const entered = gate();
      const release = gate();
      let written: Promise<BindResult> | undefined;
      hooks.bind = async (_params, real) => {
        entered.open();
        await release.wait;
        written = real();
        return await written;
      };
      const ws = await socket();
      const wsClosed = closed(ws);
      const pending = connectPhone(ws, "old-way-gives-up", { platformToken: token() }).catch(() => undefined);
      await entered.wait;
      ws.close();
      await wsClosed;
      release.open();
      await pending;
      await written;
      // Written, then undone once the handshake sees the socket closed.
      await expect
        .poll(async () => (await getPairedDevice(identity.deviceId))?.platformSignIn, { timeout: 5_000 })
        .toBeUndefined();
      await expectUntouched("old-way-gives-up", identity, deviceToken, before);
    });

    test("is bound and connects when revoking its renewal key fails", async () => {
      const { identity } = await pairOldWay("old-way-renewal-key");
      hooks.revokeRenewalKey = async () => {
        throw new Error("auth store locked");
      };
      const res = await connectPhone(await socket(), "old-way-renewal-key", {
        platformToken: token({ deviceId: "renewal-key-device" }),
      });
      expect(res.ok, res.error?.message).toBe(true);
      expect((await getPairedDevice(identity.deviceId))?.platformSignIn?.deviceId).toBe("renewal-key-device");
      expect(presentAsConnected(identity.deviceId)).toBe(true);
    });
  });

  describe("a new key", () => {
    /** Refused, and nothing of it left: no record (not denylisted either), no presence. */
    async function expectNothingLeft(name: string) {
      const deviceId = loadOrCreateDeviceIdentity(identityPath(name)).deviceId;
      await expect.poll(async () => await getPairedDevice(deviceId), { timeout: 5_000 }).toBeNull();
      expect(presentAsConnected(deviceId)).toBe(false);
    }

    test("leaves no record when the binding throws", async () => {
      hooks.bind = async () => {
        throw new Error("disk full");
      };
      const res = await connectPhone(await socket(), "new-throws", { platformToken: token() });
      expect(res.ok).toBe(false);
      expect(res.error?.details).toEqual({ code: "PLATFORM_TOKEN_INVALID", reason: "unavailable" });
      await expectNothingLeft("new-throws");
    });

    test("leaves no record when another key binds the platform device first", async () => {
      hooks.bind = async () => ({ ok: false, reason: "bound-elsewhere", heldBy: "another-key" });
      const res = await connectPhone(await socket(), "new-elsewhere", { platformToken: token() });
      expect(res.ok).toBe(false);
      expect(res.error?.details).toEqual({ code: "PLATFORM_TOKEN_INVALID", reason: "device-bound-elsewhere" });
      await expectNothingLeft("new-elsewhere");
    });

    test("leaves no record when its record is gone from under the binding", async () => {
      hooks.bind = async () => ({ ok: false, reason: "missing" });
      const res = await connectPhone(await socket(), "new-missing", { platformToken: token() });
      expect(res.ok).toBe(false);
      await expectNothingLeft("new-missing");
    });

    test("pairs nothing when the platform's keys cannot be read", async () => {
      verdicts.set("unreadable", { ok: false, reason: "unavailable", detail: "JWKSTimeout" });
      const res = await connectPhone(await socket(), "new-unavailable", { platformToken: "unreadable" });
      expect(res.ok).toBe(false);
      await expectNothingLeft("new-unavailable");
    });

    test("pairs nothing when its socket closes while its token is checked", async () => {
      const answer = gate();
      let asked = false;
      setProcessPlatformTokenVerifier({
        verifyPlatformToken: async (): Promise<PlatformTokenVerdict> => {
          asked = true;
          await answer.wait;
          return { ok: true, claims: claims({ subject: "closed-in-check", deviceId: "closed-in-check-device" }) };
        },
      });
      const ws = await socket();
      const wsClosed = closed(ws);
      const pending = connectPhone(ws, "new-closed-in-check", { platformToken: "slow" }).catch(() => undefined);
      await expect.poll(() => asked, { timeout: 5_000 }).toBe(true);
      ws.close();
      await wsClosed;
      answer.open();
      await pending;
      // The handshake runs on as far as signing the person in, and pairs nothing after.
      await expect
        .poll(() => peekProcessPlayerOneAuthService()?.getUser("closed-in-check"), { timeout: 5_000 })
        .toBeDefined();
      await settle();
      await expectNothingLeft("new-closed-in-check");
    });

    test("leaves no record when its socket closes while it is paired", async () => {
      const entered = gate();
      const release = gate();
      hooks.approve = async () => {
        entered.open();
        await release.wait;
      };
      const ws = await socket();
      const wsClosed = closed(ws);
      const pending = connectPhone(ws, "new-closed-in-pairing", { platformToken: token() }).catch(() => undefined);
      await entered.wait;
      ws.close();
      await wsClosed;
      hooks.approve = undefined;
      release.open();
      await pending;
      // The approval went through and wrote the record; the handshake then takes it away again.
      const approval = (await hooks.approved) as { status?: string } | null;
      expect(approval?.status).toBe("approved");
      await settle();
      await expectNothingLeft("new-closed-in-pairing");
    });

    test("leaves no record when its socket closes while the binding is written", async () => {
      const entered = gate();
      const release = gate();
      let written: Promise<BindResult> | undefined;
      hooks.bind = async (_params, real) => {
        entered.open();
        await release.wait;
        written = real();
        return await written;
      };
      const ws = await socket();
      const wsClosed = closed(ws);
      const pending = connectPhone(ws, "new-closed-in-binding", { platformToken: token() }).catch(() => undefined);
      await entered.wait;
      ws.close();
      await wsClosed;
      release.open();
      await pending;
      expect((await written)?.ok).toBe(true);
      await settle();
      await expectNothingLeft("new-closed-in-binding");
    });

    test("is bound and connects when revoking its renewal key fails", async () => {
      hooks.revokeRenewalKey = async () => {
        throw new Error("auth store locked");
      };
      const deviceId = loadOrCreateDeviceIdentity(identityPath("new-renewal-key")).deviceId;
      const res = await connectPhone(await socket(), "new-renewal-key", {
        platformToken: token({ deviceId: "new-renewal-key-device" }),
      });
      expect(res.ok, res.error?.message).toBe(true);
      expect((await getPairedDevice(deviceId))?.platformSignIn?.deviceId).toBe("new-renewal-key-device");
    });
  });

  describe("a phone already bound, with another connection open in the same role", () => {
    async function boundWithLiveSocket(name: string) {
      const platformToken = token({ deviceId: `${name}-device` });
      const live = await socket();
      let liveClose: { code: number } | undefined;
      void closed(live).then((result) => {
        liveClose = result;
      });
      const first = await connectPhone(live, name, { platformToken });
      expect(first.ok, first.error?.message).toBe(true);
      const liveToken = (first.payload as { auth?: { deviceToken?: string } }).auth?.deviceToken ?? ""; // secret-scan-ok: read off the test's own hello
      const deviceId = loadOrCreateDeviceIdentity(identityPath(name)).deviceId;
      return { live, platformToken, liveToken, deviceId, liveClosed: () => liveClose };
    }

    test("stays present, its token working, when the older of its two connections closes", async () => {
      const phone = await boundWithLiveSocket("bound-older-closes");
      const newer = await connectPhone(await socket(), "bound-older-closes", { platformToken: phone.platformToken }); // secret-scan-ok: a stand-in token name
      expect(newer.ok, newer.error?.message).toBe(true);
      phone.live.close();
      await expect.poll(() => phone.liveClosed(), { timeout: 5_000 }).toBeDefined();
      await settle();
      expect(presentAsConnected(phone.deviceId)).toBe(true);
      expect((await getPairedDevice(phone.deviceId))?.lastDisconnectedAtMs).toBeUndefined();
      expect(await tokenWorks(phone.deviceId, phone.liveToken)).toBe(true);
    });

    test("connects again beside it, handed the same token", async () => {
      const phone = await boundWithLiveSocket("bound-again");
      const again = await connectPhone(await socket(), "bound-again", { platformToken: phone.platformToken }); // secret-scan-ok: a stand-in token name
      expect(again.ok, again.error?.message).toBe(true);
      expect((again.payload as { auth?: { deviceToken?: string } }).auth?.deviceToken).toBe(phone.liveToken);
      expect(await tokenWorks(phone.deviceId, phone.liveToken)).toBe(true);
      expect(phone.liveClosed()).toBeUndefined();
    });

    test("leaves the open connection's token working when a second connect is refused", async () => {
      const phone = await boundWithLiveSocket("bound-refused");
      const before = await getPairedDevice(phone.deviceId);
      for (const outcome of ["bound-elsewhere", "missing", "throws"] as const) {
        hooks.bind = async () => {
          if (outcome === "throws") {
            throw new Error("disk full");
          }
          return outcome === "missing"
            ? { ok: false, reason: "missing" }
            : { ok: false, reason: "bound-elsewhere", heldBy: "another-key" };
        };
        const res = await connectPhone(await socket(), "bound-refused", { platformToken: phone.platformToken }); // secret-scan-ok: a stand-in token name
        expect(res.ok, outcome).toBe(false);
        const after = await getPairedDevice(phone.deviceId);
        expect(after?.platformSignIn, outcome).toEqual(before?.platformSignIn);
        expect(after?.tokens?.operator?.token, outcome).toBe(phone.liveToken);
        expect(await tokenWorks(phone.deviceId, phone.liveToken), outcome).toBe(true);
      }
      expect(phone.liveClosed()).toBeUndefined();
    });
  });

  describe("a sign-in that fails beside another connection of the same phone", () => {
    /** A platform connect held right after its binding is written, until it is let go on or gives up. */
    async function heldAfterBinding(name: string, platformToken: string) {
      const entered = gate();
      const release = gate();
      hooks.afterBinding = async () => {
        hooks.afterBinding = undefined;
        entered.open();
        await release.wait;
      };
      const ws = await socket();
      const answer = connectPhone(ws, name, { platformToken }).catch(() => undefined);
      await entered.wait;
      return {
        goOn: async () => {
          release.open();
          return await answer;
        },
        giveUp: async () => {
          const wsClosed = closed(ws);
          ws.close();
          await wsClosed;
          release.open();
          await answer;
          await settle();
        },
      };
    }

    test("leaves no binding when the phone is live on its device token", async () => {
      const { identity, deviceToken } = await pairOldWay("beside-old-way");
      const live = await connectPhone(await socket(), "beside-old-way", { deviceToken });
      expect(live.ok, live.error?.message).toBe(true);
      const failing = await heldAfterBinding("beside-old-way", token());
      expect((await getPairedDevice(identity.deviceId))?.platformSignIn).toBeDefined();
      await failing.giveUp();
      expect((await getPairedDevice(identity.deviceId))?.platformSignIn).toBeUndefined();
      const back = await connectPhone(await socket(), "beside-old-way", { deviceToken });
      expect(back.ok, back.error?.message).toBe(true);
    });

    test("leaves no binding when the socket closes while the renewal key is revoked", async () => {
      const { identity, deviceToken } = await pairOldWay("closes-in-renewal-key");
      const entered = gate();
      const release = gate();
      hooks.revokeRenewalKey = async () => {
        entered.open();
        await release.wait;
      };
      const ws = await socket();
      const wsClosed = closed(ws);
      const pending = connectPhone(ws, "closes-in-renewal-key", { platformToken: token() }).catch(() => undefined);
      await entered.wait;
      ws.close();
      await wsClosed;
      release.open();
      await pending;
      await expect
        .poll(async () => (await getPairedDevice(identity.deviceId))?.platformSignIn, { timeout: 5_000 })
        .toBeUndefined();
      const back = await connectPhone(await socket(), "closes-in-renewal-key", { deviceToken });
      expect(back.ok, back.error?.message).toBe(true);
    });

    test("leaves a device removed that its owner removes meanwhile", async () => {
      const { identity } = await pairOldWay("removed-meanwhile");
      const failing = await heldAfterBinding("removed-meanwhile", token());
      await removePairedDevice(identity.deviceId, undefined, { revoke: false });
      await failing.giveUp();
      expect(await getPairedDevice(identity.deviceId)).toBeNull();
    });

    test("leaves no binding when the handshake throws after the binding", async () => {
      const { identity, deviceToken } = await pairOldWay("throws-after-binding");
      hooks.afterBinding = async () => {
        hooks.afterBinding = undefined;
        throw new Error("disk full");
      };
      await connectPhone(await socket(), "throws-after-binding", { platformToken: token() }).catch(() => undefined);
      await expect
        .poll(async () => (await getPairedDevice(identity.deviceId))?.platformSignIn, { timeout: 5_000 })
        .toBeUndefined();
      const back = await connectPhone(await socket(), "throws-after-binding", { deviceToken });
      expect(back.ok, back.error?.message).toBe(true);
    });

    test.each(["paired the old way", "a new key"] as const)(
      "keeps what a retry relies on when the first fails before the retry is bound, %s",
      async (kind) => {
        const name = `retry-unbound-${kind.replaceAll(" ", "-")}`;
        if (kind === "paired the old way") {
          await pairOldWay(name);
        }
        const deviceId = loadOrCreateDeviceIdentity(identityPath(name)).deviceId;
        const platformToken = token({ deviceId: `${name}-device` });
        const first = await heldAfterBinding(name, platformToken);
        const entered = gate();
        const release = gate();
        hooks.bind = async (_params, real) => {
          hooks.bind = undefined;
          entered.open();
          await release.wait;
          return await real();
        };
        let renewalKeyRevoked = 0;
        hooks.revokeRenewalKey = async () => {
          renewalKeyRevoked += 1;
        };
        const retry = connectPhone(await socket(), name, { platformToken });
        await entered.wait;
        const firstGone = first.giveUp();
        release.open();
        const res = await retry;
        await firstGone;
        expect(res.ok, res.error?.message).toBe(true);
        expect((await getPairedDevice(deviceId))?.platformSignIn?.deviceId).toBe(`${name}-device`);
        // The first sign-in's binding was never registered, so this is still the first time the record is bound.
        expect(renewalKeyRevoked).toBe(1);
      },
    );

    describe.each(["paired the old way", "a new key"] as const)("two sign-ins at once, %s", (kind) => {
      async function twoHeld(name: string) {
        const old = kind === "paired the old way" ? await pairOldWay(name) : undefined;
        const deviceId = loadOrCreateDeviceIdentity(identityPath(name)).deviceId;
        const platformToken = token({ deviceId: `${name}-device` });
        const first = await heldAfterBinding(name, platformToken);
        const second = await heldAfterBinding(name, platformToken);
        return { name, deviceId, deviceToken: old?.deviceToken, first, second }; // secret-scan-ok: a variable
      }

      test.each(["first", "second"] as const)(
        "keeps the binding of the one that connects when the %s fails",
        async (failing) => {
          const phone = await twoHeld(`one-fails-${failing}-${kind.replaceAll(" ", "-")}`);
          await phone[failing].giveUp();
          const res = await phone[failing === "first" ? "second" : "first"].goOn();
          expect(res?.ok, res?.error?.message).toBe(true);
          expect((await getPairedDevice(phone.deviceId))?.platformSignIn?.deviceId).toBe(`${phone.name}-device`);
        },
      );

      test.each(["first", "second"] as const)(
        "leaves nothing of either when both fail, the %s one first",
        async (failing) => {
          const phone = await twoHeld(`both-fail-${failing}-${kind.replaceAll(" ", "-")}`);
          await phone[failing].giveUp();
          await phone[failing === "first" ? "second" : "first"].giveUp();
          const after = await getPairedDevice(phone.deviceId);
          if (!phone.deviceToken) {
            expect(after).toBeNull();
            return;
          }
          expect(after?.platformSignIn).toBeUndefined();
          const back = await connectPhone(await socket(), phone.name, { deviceToken: phone.deviceToken }); // secret-scan-ok: a variable
          expect(back.ok, back.error?.message).toBe(true);
        },
      );
    });
  });
});
