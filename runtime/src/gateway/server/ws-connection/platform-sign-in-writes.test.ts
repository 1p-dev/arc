import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryFiles } from "./platform-sign-in-writes.test-helpers.js";

/**
 * What failed platform sign-ins of one device leave behind, on the real pairing store with its files in memory: every
 * order in which two of them can end, what an owner changes meanwhile, writes that fail or hang, and random rounds of
 * all of it from fixed seeds. The handshake around it is in `server.platform-token-binding.test.ts`.
 */

const memory = vi.hoisted(() => ({ files: undefined as unknown as MemoryFiles }));
vi.mock("../../../infra/json-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../infra/json-files.js")>();
  const helpers = await import("./platform-sign-in-writes.test-helpers.js");
  memory.files ??= helpers.createMemoryFiles();
  return {
    ...actual,
    readJsonFile: async (filePath: string) => await helpers.readMemoryJson(memory.files, filePath),
    writeJsonAtomic: async (filePath: string, value: unknown) =>
      await helpers.writeMemoryJson(memory.files, filePath, value),
  };
});
vi.mock("../../../infra/pairing-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../infra/pairing-files.js")>();
  const helpers = await import("./platform-sign-in-writes.test-helpers.js");
  memory.files ??= helpers.createMemoryFiles();
  return {
    ...actual,
    readJsonFileStrict: async (filePath: string) => await helpers.readMemoryJson(memory.files, filePath),
  };
});

const store = await import("../../../infra/device-pairing.js");
const writes = await import("./platform-sign-in-writes.js");
const { pairForTest, playRound, resetMemoryFiles } = await import("./platform-sign-in-writes.test-helpers.js");

const DEVICE = "phone-key";
const ONE = { deviceId: "platform-1", subject: "person-1" };
const TWO = { deviceId: "platform-1", subject: "person-2" };
const EARLIER = { deviceId: "platform-0", subject: "person-0" };

type SignIn = Awaited<ReturnType<typeof writes.joinPlatformSignIns>>;
const join = async (deviceId = DEVICE) => await writes.joinPlatformSignIns(deviceId);
const record = async (deviceId = DEVICE) => await store.getPairedDevice(deviceId);
const pair = async (signIn?: SignIn, deviceId = DEVICE) => await pairForTest(store, deviceId, signIn?.onWrite);
const forget = async () => await store.removePairedDevice(DEVICE, undefined, { revoke: false });

function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** Records made in one test never share a creation time. */
let clock = 1_800_000_000_000;

beforeEach(() => {
  resetMemoryFiles(memory.files);
  vi.spyOn(Date, "now").mockImplementation(() => (clock += 1));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  expect(writes.countDevicesSigningInForTest()).toBe(0);
});

describe.each(["paired before", "a new key"] as const)("two sign-ins of one device, %s", (kind) => {
  async function first(): Promise<{ signIn: SignIn; before: Awaited<ReturnType<typeof record>> }> {
    if (kind === "paired before") {
      await pair();
    }
    const before = await record();
    const signIn = await join();
    if (kind === "a new key") {
      await pair(signIn);
    }
    await signIn.bind(ONE);
    return { signIn, before };
  }

  it.each(["first", "second"] as const)("go back to the start when both fail, the %s one first", async (order) => {
    const { signIn, before } = await first();
    const second = await join();
    await second.bind(TWO);
    const [one, other, stays] = order === "first" ? [signIn, second, TWO] : [second, signIn, ONE];
    await one.leave();
    expect((await record())?.platformSignIn).toEqual(stays);
    await other.leave();
    expect(await record()).toEqual(before);
  });

  it("go back to the start when the first fails before the second binds, and the second then fails unbound", async () => {
    const { signIn, before } = await first();
    const second = await join();
    await signIn.leave();
    expect(await record()).not.toBeNull();
    await second.leave();
    expect(await record()).toEqual(before);
  });

  it.each(["before", "after"] as const)(
    "keep the binding of the one that connects, the other failing %s",
    async (when) => {
      const { signIn } = await first();
      const second = await join();
      await second.bind(TWO);
      if (when === "before") {
        await second.leave();
      }
      signIn.registered();
      await second.leave();
      expect((await record())?.platformSignIn).toEqual(ONE);
    },
  );
});

describe("what an owner changes while a sign-in runs", () => {
  it("leaves a removed device removed", async () => {
    await pair();
    const signIn = await join();
    await signIn.bind(ONE);
    await forget();
    await signIn.leave();
    expect(await record()).toBeNull();
  });

  it("leaves a device paired again as it is", async () => {
    const signIn = await join();
    await pair(signIn);
    await signIn.bind(ONE);
    await forget();
    const again = await pair();
    await signIn.leave();
    expect(await record()).toEqual(again);
  });

  it("puts no binding of the removed record on the new one", async () => {
    await pair();
    await store.bindPairedDeviceToPlatformDevice(DEVICE, EARLIER);
    const signIn = await join();
    await signIn.bind(ONE);
    await forget();
    const again = await pair();
    const second = await join();
    await second.bind(ONE);
    await signIn.leave();
    await second.leave();
    expect(await record()).toEqual(again);
  });

  it.each(["revokeDeviceToken", "rotateDeviceToken"] as const)(
    "keeps a new record after %s, unbound",
    async (change) => {
      const signIn = await join();
      await pair(signIn);
      await signIn.bind(ONE);
      await store[change]({ deviceId: DEVICE, role: "operator" });
      const changed = await record();
      await signIn.leave();
      const after = await record();
      expect(after?.tokens).toEqual(changed?.tokens);
      expect(after?.platformSignIn).toBeUndefined();
    },
  );

  it("leaves a binding that none of the sign-ins wrote", async () => {
    await pair();
    const signIn = await join();
    await signIn.bind(ONE);
    await store.bindPairedDeviceToPlatformDevice(DEVICE, EARLIER);
    await signIn.leave();
    expect((await record())?.platformSignIn).toEqual(EARLIER);
  });
});

it("leaves another device's sign-in alone", async () => {
  await pair();
  await pair(undefined, "other-key");
  const [signIn, other] = [await join(), await join("other-key")];
  await signIn.bind(ONE);
  await other.bind({ deviceId: "platform-9", subject: "person-9" });
  await signIn.leave();
  other.registered();
  expect((await record("other-key"))?.platformSignIn?.subject).toBe("person-9");
  expect((await record())?.platformSignIn).toBeUndefined();
});

describe("a write that fails or hangs", () => {
  it.each(["before", "after"] as const)("undoes a binding whose save throws %s it is on disk", async (when) => {
    await pair();
    const signIn = await join();
    memory.files.failure = () => when;
    await expect(signIn.bind(ONE)).rejects.toThrow("disk full");
    memory.files.failure = () => undefined;
    await signIn.leave();
    expect((await record())?.platformSignIn).toBeUndefined();
  });

  it("drops the shared entry when the undo itself fails", async () => {
    await pair();
    const signIn = await join();
    await signIn.bind(ONE);
    memory.files.failure = () => "before";
    await expect(signIn.leave()).rejects.toThrow("disk full");
  });

  // A new sign-in that joins before the undo has read the record is one the undo keeps it for; one that joins while
  // the removal is being saved finds no record.
  it.each<["read" | "write", string]>([
    ["read", "keeps the record for it"],
    ["write", "has removed the record"],
  ])("holds a new sign-in while an undo waits for its %s, which then %s", async (held) => {
    const signIn = await join();
    await pair(signIn);
    const undo = gate();
    const reached = gate();
    memory.files.pause = async (step) => {
      if (step === held) {
        reached.open();
        await undo.wait;
      }
    };
    const leaving = signIn.leave();
    await reached.wait;
    let joined = false;
    const next = join().then((value) => {
      joined = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(joined).toBe(false);
    undo.open();
    await leaving;
    const second = await next;
    const found = await record();
    expect(found === null).toBe(held === "write");
    expect(found?.platformSignIn).toBeUndefined();
    await second.leave();
    expect(await record()).toBeNull();
  });

  it("gives up a hung undo, lets the new sign-in go on, and changes nothing when the undo wakes up late", async () => {
    const signIn = await join();
    await pair(signIn);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const disk = gate();
    memory.files.pause = async () => await disk.wait;
    const leaving = expect(signIn.leave()).rejects.toThrow("timed out");
    const next = join();
    await vi.advanceTimersByTimeAsync(writes.PLATFORM_UNDO_TIMEOUT_MS);
    await leaving;
    const second = await next;
    memory.files.pause = async () => {};
    disk.open();
    // Behind the late undo on the store's lock, so it has run by the time this one binds.
    await second.bind(ONE);
    second.registered();
    expect((await record())?.platformSignIn).toEqual(ONE);
  });
});

describe("random rounds from fixed seeds", () => {
  const ROUNDS = 400;
  it.each([
    ["sign-ins only", { ownerActs: false, writesFail: false }],
    ["with an owner's change", { ownerActs: true, writesFail: false }],
    ["with writes that fail", { ownerActs: false, writesFail: true }],
    ["with both", { ownerActs: true, writesFail: true }],
  ])("%s", async (_name, kind) => {
    vi.mocked(Date.now).mockRestore();
    const wrong: string[] = [];
    let judged = 0;
    for (let seed = 0; seed < ROUNDS; seed += 1) {
      const round = await playRound(store, writes, memory.files, seed, kind);
      judged += round.judged ? 1 : 0;
      if (round.problems.length > 0) {
        wrong.push(`seed ${seed}: ${round.story} => ${round.problems.join("; ")}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(judged).toBeGreaterThan(ROUNDS * 0.8);
  });
});
