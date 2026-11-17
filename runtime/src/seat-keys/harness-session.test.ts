import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveApiKeyByToken } from "../gateway/api-keys-store.js";
import { sweepSeatKeys } from "./boot.js";
import { endAllSeatKeys } from "./end.js";
import {
  harnessSessionModelOfKey,
  readHarnessSessionEndpointAccess,
  resetHarnessSessionKeysForTests,
} from "./harness-session-registry.js";
import { HARNESS_SESSION_KEY_LIMITS } from "./harness-session-seat.js";
import { endHarnessSessionKey, ensureHarnessSessionKey, harnessSessionWasRouted } from "./harness-session.js";
import {
  advance,
  PROJECT,
  seatKeyWorld,
  settle,
  setUpSeatKeyWorld,
  tearDownSeatKeyWorld,
} from "./seat-keys.test-helpers.js";
import { countLiveSeatKeys, listLiveSeatKeys, readSeatKeyRow } from "./store.js";

/**
 * A harness session's own endpoint key (`harness-session.ts`): made by the gateway for a coding harness it runs on
 * this machine, one per session for the session's whole life, so the endpoint can tell each request's session and
 * keep it on one account; ended when the session ends, and refused once the session no longer stands.
 */

const SESSION = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const deps = { listenerPort: async () => 4321, inGateway: () => true };

async function ensure(sessionKey = SESSION, harness = "claude") {
  const access = await ensureHarnessSessionKey({ sessionKey, harness, deps });
  if (!access) {
    throw new Error("no key was made");
  }
  return access;
}

function keyIdOf(token: string): string {
  const record = resolveApiKeyByToken(token);
  if (!record) {
    throw new Error("the token does not resolve");
  }
  return record.id;
}

beforeEach(async () => {
  await setUpSeatKeyWorld();
  seatKeyWorld().acpAgents.set(SESSION, "claude");
});

afterEach(async () => {
  resetHarnessSessionKeysForTests();
  await tearDownSeatKeyWorld();
});

describe("a harness session's endpoint key", () => {
  it("is a completions key recorded for the session as harness:<name>, with the endpoint's surfaces on the seat listener", async () => {
    const access = await ensure();

    const record = resolveApiKeyByToken(access.token);
    expect(record?.scopes).toEqual(["completions"]);
    expect(readSeatKeyRow(record?.id ?? "")).toMatchObject({
      resource: "harness:claude",
      sessionKey: SESSION,
      agentId: "claude",
      projectId: PROJECT,
      vaultItemId: "",
    });
    expect(access.endpoints).toMatchObject({
      anthropic: "http://127.0.0.1:4321/proxy/anthropic",
      openai: "http://127.0.0.1:4321/proxy/openai/v1",
    });
    // Nothing went to the vault: the token is in memory and the harness's environment only.
    expect(seatKeyWorld().vaultValues).toEqual([]);
  });

  it("is the same key at every later start and turn of the session, and two starts at once make one", async () => {
    const [a, b] = await Promise.all([ensure(), ensure()]);
    const c = await ensure();

    expect(new Set([a.token, b.token, c.token]).size).toBe(1);
    expect(listLiveSeatKeys({ sessionKey: SESSION })).toHaveLength(1);
  });

  it("carries the models the harness may name, as the endpoint serves them at each start, on the same key", async () => {
    const first = await ensureHarnessSessionKey({
      sessionKey: SESSION,
      harness: "claude",
      deps,
      models: { main: "claude-opus-5-5", served: [{ id: "claude-opus-5-5", names: { "claude-cli": "opus" } }] },
    });
    const again = await ensureHarnessSessionKey({
      sessionKey: SESSION,
      harness: "claude",
      deps,
      models: { main: "claude-sonnet-5-5", served: [{ id: "claude-sonnet-5-5", names: { "claude-cli": "sonnet" } }] },
    });

    expect(first?.models?.main).toBe("claude-opus-5-5");
    expect(again?.token).toBe(first?.token);
    expect(again?.models?.main).toBe("claude-sonnet-5-5");
    expect(readHarnessSessionEndpointAccess(SESSION)?.models?.main).toBe("claude-sonnet-5-5");
    // What the endpoint serves this session's key for a model it does not serve.
    expect(harnessSessionModelOfKey(keyIdOf(again?.token ?? ""))).toEqual({ id: "claude-sonnet-5-5" });
    expect(harnessSessionModelOfKey("ak_someone_else")).toBeUndefined();
  });

  it("ends when the session ends: the token stops working at once, and a new start gets a new key", async () => {
    const first = await ensure();
    const firstId = keyIdOf(first.token);
    await endHarnessSessionKey(SESSION, "released");

    expect(resolveApiKeyByToken(first.token)).toBeNull();
    expect(readSeatKeyRow(firstId)).toMatchObject({ endReason: "released" });
    const second = await ensure();
    expect(second.token).not.toBe(first.token);
    expect(resolveApiKeyByToken(second.token)).not.toBeNull();
  });

  it.each([
    ["its session row is deleted", () => seatKeyWorld().deletedSessions.add(SESSION), "session-gone"],
    ["its session is halted", () => seatKeyWorld().halts.set(SESSION, Date.now()), "halted"],
    ["its session runs another harness", () => seatKeyWorld().acpAgents.set(SESSION, "codex"), "session-gone"],
  ])("is refused, and ended, once %s", async (_case, change, reason) => {
    const access = await ensure();
    const keyId = keyIdOf(access.token);
    change();

    expect(resolveApiKeyByToken(access.token)).toBeNull();
    await settle();
    expect(readSeatKeyRow(keyId)).toMatchObject({ endReason: reason });
  });

  it("stands before the session's row has its ACP block, while the harness first starts", async () => {
    seatKeyWorld().acpAgents.delete(SESSION);
    const access = await ensure();

    expect(resolveApiKeyByToken(access.token)).not.toBeNull();
  });

  it("is gone with the gateway that held it: an unheld key is refused, and the boot sweep ends it as seat-gone", async () => {
    const access = await ensure();
    const keyId = keyIdOf(access.token);
    // A restart: the registry is memory.
    resetHarnessSessionKeysForTests();
    await sweepSeatKeys({ atBoot: true });

    expect(readSeatKeyRow(keyId)).toMatchObject({ endReason: "seat-gone" });
    expect(resolveApiKeyByToken(access.token)).toBeNull();
  });

  it("is not governed by the operator's seat-key switch, nor counted against the machine seats' bounds", async () => {
    const access = await ensure();
    seatKeyWorld().switchOn = false;
    await endAllSeatKeys("switch-off");

    expect(resolveApiKeyByToken(access.token)).not.toBeNull();
    expect(countLiveSeatKeys()).toBe(0);
  });

  it("is made again at a start close to its backstop, and the old one ends", async () => {
    const first = await ensure();
    const firstId = keyIdOf(first.token);
    advance(HARNESS_SESSION_KEY_LIMITS.maxLifetimeMs - HARNESS_SESSION_KEY_LIMITS.renewWithinMs + 60_000);
    const second = await ensure();

    expect(second.token).not.toBe(first.token);
    expect(readSeatKeyRow(firstId)).toMatchObject({ endReason: "lapsed" });
    expect(resolveApiKeyByToken(second.token)).not.toBeNull();
  });

  it("is not made, and leaves no row, when the seat listener cannot open", async () => {
    const access = await ensureHarnessSessionKey({
      sessionKey: SESSION,
      harness: "claude",
      deps: {
        ...deps,
        listenerPort: async () => {
          throw new Error("no port");
        },
      },
    });

    expect(access).toBeUndefined();
    expect(listLiveSeatKeys()).toEqual([]);
  });

  it("is made only in the gateway process, the one place its check is wired", async () => {
    const access = await ensureHarnessSessionKey({
      sessionKey: SESSION,
      harness: "claude",
      deps: { ...deps, inGateway: () => false },
    });

    expect(access).toBeUndefined();
    expect(listLiveSeatKeys()).toEqual([]);
  });

  it("is not made for a session halted as it is made, and the row it got is ended", async () => {
    seatKeyWorld().halts.set(SESSION, Date.now());

    expect(await ensureHarnessSessionKey({ sessionKey: SESSION, harness: "claude", deps })).toBeUndefined();
    expect(listLiveSeatKeys()).toEqual([]);
  });

  it("is made after a restart even before the boot sweep ended the last gateway's row for the session", async () => {
    const before = await ensure();
    const beforeId = keyIdOf(before.token);
    // A restart: the registry is gone, the row is still live.
    resetHarnessSessionKeysForTests();
    const after = await ensure();

    expect(after.token).not.toBe(before.token);
    expect(readSeatKeyRow(beforeId)).toMatchObject({ endReason: "seat-gone" });
    expect(listLiveSeatKeys({ sessionKey: SESSION })).toHaveLength(1);
  });

  it("leaves a record that the session started routed, which outlives its keys", async () => {
    expect(harnessSessionWasRouted(SESSION)).toBe(false);
    await ensure();
    await endHarnessSessionKey(SESSION, "released");

    expect(harnessSessionWasRouted(SESSION)).toBe(true);
    expect(harnessSessionWasRouted("agent:claude:acp:someone-else")).toBe(false);
  });
});
