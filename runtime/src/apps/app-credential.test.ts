import { describe, expect, it } from "vitest";
import {
  APP_CREDENTIAL_PATTERN,
  APP_CREDENTIAL_TTL_MS,
  APP_INSTANCE_ID_PATTERN,
  createAppCredentialStore,
  type AppCredentialEnded,
} from "./app-credential.js";
import type { AppRef } from "./types.js";

const LIVE: AppRef = { source: "arc", name: "arc-live" };
const OTHER: AppRef = { source: "arc", name: "pulse" };
const PROJECT_APP: AppRef = { source: "project", projectId: "proj-a", name: "arc-live" };

function store(opts: { cap?: number } = {}) {
  let at = 1_000_000;
  let counter = 0;
  const ended: AppCredentialEnded[] = [];
  let sweeping = 0;
  const sessions = createAppCredentialStore({
    now: () => at,
    randomHex: () => (counter++).toString(16).padStart(32, "0"),
    startSweep: () => {
      sweeping += 1;
      return () => {
        sweeping -= 1;
      };
    },
    ...(opts.cap ? { cap: opts.cap } : {}),
  });
  sessions.onRevoke((batch) => ended.push(...batch));
  return {
    sessions,
    ended,
    advance: (ms: number) => {
      at += ms;
    },
    sweeping: () => sweeping,
  };
}

describe("app sessions", () => {
  it("mints a credential and an instance id of their own shapes, read and write only, bound to the app and device", () => {
    const { sessions } = store();
    const record = sessions.mint({ ref: LIVE, title: "Arc live", mintedByDeviceId: "device-1" });
    expect(record.credential).toMatch(APP_CREDENTIAL_PATTERN);
    expect(record.instanceId).toMatch(APP_INSTANCE_ID_PATTERN);
    expect(record.scopes).toEqual(["operator.read", "operator.write"]);
    expect(record).toMatchObject({ ref: LIVE, title: "Arc live", mintedByDeviceId: "device-1" });
    expect(record.expiresAt - record.mintedAt).toBe(APP_CREDENTIAL_TTL_MS);
    expect(sessions.get(record.credential)).toBe(record);
    expect(sessions.getByInstance(record.instanceId)).toBe(record);
  });

  it("never carries admin, approvals or pairing", () => {
    const { sessions } = store();
    const { scopes } = sessions.mint({ ref: LIVE, title: "Arc live" });
    for (const scope of ["operator.admin", "operator.approvals", "operator.pairing"]) {
      expect(scopes).not.toContain(scope);
    }
  });

  it("is refused once expired, and an expired credential is never renewed", () => {
    const { sessions, ended, advance } = store();
    const record = sessions.mint({ ref: LIVE, title: "Arc live" });
    advance(APP_CREDENTIAL_TTL_MS - 1);
    expect(sessions.isLive(record.credential)).toBe(true);
    advance(1);
    expect(sessions.isLive(record.credential)).toBe(false);
    expect(sessions.getByInstance(record.instanceId)).toBeUndefined();
    expect(sessions.renew(record.credential)).toBeNull();
    expect(ended).toEqual([{ record, reason: "expired" }]);
  });

  it("renews the same credential by a whole lifetime from now", () => {
    const { sessions, advance } = store();
    const record = sessions.mint({ ref: LIVE, title: "Arc live" });
    advance(APP_CREDENTIAL_TTL_MS - 10);
    const renewed = sessions.renew(record.credential);
    expect(renewed?.credential).toBe(record.credential);
    expect(renewed?.instanceId).toBe(record.instanceId);
    advance(APP_CREDENTIAL_TTL_MS - 1);
    expect(sessions.isLive(record.credential)).toBe(true);
    advance(1);
    expect(sessions.isLive(record.credential)).toBe(false);
  });

  it("ends every credential of an app when it is removed, and no other app's", () => {
    const { sessions, ended } = store();
    const live = sessions.mint({ ref: LIVE, title: "Arc live" });
    const project = sessions.mint({ ref: PROJECT_APP, title: "Arc live (copy)" });
    const other = sessions.mint({ ref: OTHER, title: "Pulse" });
    expect(sessions.revokeForApp(LIVE)).toBe(1);
    expect(sessions.isLive(live.credential)).toBe(false);
    expect(sessions.isLive(project.credential)).toBe(true);
    expect(sessions.isLive(other.credential)).toBe(true);
    expect(sessions.revokeForApp({ source: "project", projectId: "proj-b", name: "arc-live" })).toBe(0);
    expect(sessions.revokeForApp(PROJECT_APP)).toBe(1);
    expect(ended.map((entry) => [entry.record.credential, entry.reason])).toEqual([
      [live.credential, "app-removed"],
      [project.credential, "app-removed"],
    ]);
  });

  it("ends every credential the minting device made when that device is revoked", () => {
    const { sessions } = store();
    const mine = sessions.mint({ ref: LIVE, title: "Arc live", mintedByDeviceId: "device-1" });
    const theirs = sessions.mint({ ref: LIVE, title: "Arc live", mintedByDeviceId: "device-2" });
    const deviceless = sessions.mint({ ref: LIVE, title: "Arc live" });
    expect(sessions.revokeForDevice("device-1")).toBe(1);
    expect(sessions.isLive(mine.credential)).toBe(false);
    expect(sessions.isLive(theirs.credential)).toBe(true);
    // An empty device id names no device, so it ends nothing (a credential with no minting device included).
    expect(sessions.revokeForDevice("")).toBe(0);
    expect(sessions.isLive(deviceless.credential)).toBe(true);
  });

  it("refuses anything that is not a live credential of the exact shape", () => {
    const { sessions } = store();
    const record = sessions.mint({ ref: LIVE, title: "Arc live" });
    for (const probe of [
      undefined,
      null,
      42,
      "",
      record.instanceId,
      record.credential.toUpperCase(),
      ` ${record.credential}`,
      `${record.credential}0`,
      record.credential.replace("appcred_", "elrc_"),
      `appcred_${"f".repeat(32)}`,
    ]) {
      expect(sessions.isLive(probe), String(probe)).toBe(false);
    }
    // An instance id is not a credential, and a credential is not an instance id.
    expect(sessions.getByInstance(record.credential)).toBeUndefined();
  });

  it("sweeps ended sessions and stops its timer when none is left", () => {
    const { sessions, ended, advance, sweeping } = store();
    const record = sessions.mint({ ref: LIVE, title: "Arc live" });
    expect(sweeping()).toBe(1);
    sessions.mint({ ref: OTHER, title: "Pulse" });
    expect(sweeping()).toBe(1);
    advance(APP_CREDENTIAL_TTL_MS);
    expect(sessions.sweep()).toBe(2);
    expect(ended.map((entry) => entry.reason)).toEqual(["expired", "expired"]);
    expect(ended[0]?.record).toBe(record);
    expect(sweeping()).toBe(0);
    expect(sessions.size()).toBe(0);
  });

  it("past its cap ends the least recently renewed, and tells the listeners", () => {
    const { sessions, ended } = store({ cap: 2 });
    const first = sessions.mint({ ref: LIVE, title: "one" });
    const second = sessions.mint({ ref: LIVE, title: "two" });
    sessions.renew(first.credential);
    const third = sessions.mint({ ref: LIVE, title: "three" });
    expect(sessions.isLive(second.credential)).toBe(false);
    expect(sessions.isLive(first.credential)).toBe(true);
    expect(sessions.isLive(third.credential)).toBe(true);
    expect(ended).toEqual([{ record: second, reason: "evicted" }]);
  });

  it("ends everything on shutdown, and a listener that throws does not stop the others", () => {
    const { sessions, ended } = store();
    sessions.onRevoke(() => {
      throw new Error("listener fault");
    });
    const later: AppCredentialEnded[] = [];
    sessions.onRevoke((batch) => later.push(...batch));
    sessions.mint({ ref: LIVE, title: "Arc live" });
    expect(sessions.revokeAll()).toBe(1);
    expect(ended.map((entry) => entry.reason)).toEqual(["shutdown"]);
    expect(later.map((entry) => entry.reason)).toEqual(["shutdown"]);
  });

  it("refuses a credential while the clock is not a number, and ends nothing until it can tell", () => {
    let at = 1_000;
    const sessions = createAppCredentialStore({ now: () => at, startSweep: () => () => undefined });
    const record = sessions.mint({ ref: LIVE, title: "Arc live" });
    at = Number.NaN;
    expect(sessions.isLive(record.credential)).toBe(false);
    expect(sessions.renew(record.credential)).toBeNull();
    expect(sessions.sweep()).toBe(0);
    at = 1_000;
    expect(sessions.isLive(record.credential)).toBe(true);
  });
});
