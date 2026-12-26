import { AsyncLocalStorage } from "node:async_hooks";
import type * as DevicePairing from "../../../infra/device-pairing.js";
import type { PairedDevice, PlatformSignInBinding } from "../../../infra/device-pairing.js";
import type * as SignInWrites from "./platform-sign-in-writes.js";

/**
 * Random overlapping platform sign-ins of one device, for `platform-sign-in-writes.test.ts`: the real pairing store on
 * files kept in memory, with a random pause at every read and write. Every record the store saves is watched, so what
 * must be left at the end is worked out from what happened and not from what the undo decided.
 */

export type MemoryFiles = {
  json: Map<string, string>;
  /** Awaited before each read and write. */
  pause: (step: "read" | "write") => Promise<void>;
  /** Whether saving `paired.json` throws, before or after the new content is there. */
  failure: () => "before" | "after" | undefined;
  onPairedSaved: (paired: Record<string, PairedDevice>) => void;
};

export function createMemoryFiles(): MemoryFiles {
  return { json: new Map(), pause: async () => {}, failure: () => undefined, onPairedSaved: () => {} };
}

export function resetMemoryFiles(files: MemoryFiles): void {
  Object.assign(files, createMemoryFiles());
}

export async function readMemoryJson<T>(files: MemoryFiles, filePath: string): Promise<T | null> {
  await files.pause("read");
  const text = files.json.get(filePath);
  return text === undefined ? null : (JSON.parse(text) as T);
}

export async function writeMemoryJson(files: MemoryFiles, filePath: string, value: unknown): Promise<void> {
  const text = JSON.stringify(value);
  await files.pause("write");
  const isPaired = filePath.endsWith("paired.json") && filePath.includes("devices");
  const failure = isPaired ? files.failure() : undefined;
  if (failure === "before") {
    throw new Error("disk full");
  }
  files.json.set(filePath, text);
  if (isPaired) {
    files.onPairedSaved(JSON.parse(text) as Record<string, PairedDevice>);
  }
  if (failure === "after") {
    throw new Error("disk full");
  }
}

/** Who makes a write: every save is judged by its writer, never by a count at the end. */
const writer = new AsyncLocalStorage<"owner" | "undo">();

type Store = typeof DevicePairing;
type Round = { problems: string[]; story: string; judged: boolean };
type Kind = { ownerActs: boolean; writesFail: boolean };

const DEVICE = "round-device";
const SCOPES = ["operator.read"];
const PEOPLE: PlatformSignInBinding[] = [
  { deviceId: "platform-1", subject: "person-1" },
  { deviceId: "platform-1", subject: "person-2" },
];
const EARLIER: PlatformSignInBinding = { deviceId: "platform-0", subject: "person-0" };
const ENDS = ["at once", "after pairing", "after binding", "after its token", "connects", "connects"] as const;
const OWNER_ACTS = ["forgets", "pairs again", "revokes", "rotates", "renames"] as const;

const person = (binding: PlatformSignInBinding | null | undefined) => (binding ? binding.subject : "none");

/** The same numbers for the same seed. */
function randomFrom(seed: number): () => number {
  let state = seed * 7919 + 17;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  for (let i = 0; i < 5; i += 1) {
    next();
  }
  return next;
}

export async function pairForTest(store: Store, deviceId: string, onWrite?: DevicePairing.OnRecordWrite) {
  const { request } = await store.requestDevicePairing({
    deviceId,
    publicKey: `key-${deviceId}`,
    role: "operator",
    scopes: SCOPES,
    clientId: "player-one-ios",
    platform: "ios",
  });
  const approved = await store.approveDevicePairing(request.requestId, { onWrite });
  return approved?.status === "approved" ? approved.device : undefined;
}

/** Plays one round; `problems` says what is wrong at its end. */
export async function playRound(
  store: Store,
  writes: typeof SignInWrites,
  files: MemoryFiles,
  seed: number,
  kind: Kind,
): Promise<Round> {
  const random = randomFrom(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
  const pause = async () => {
    for (let left = Math.floor(random() * 4); left > 0; left -= 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  resetMemoryFiles(files);
  const realNow = Date.now;
  let clock = realNow();
  // Each record made gets a time of its own, as records made by people do.
  Date.now = () => (clock += 1);

  const problems: string[] = [];
  const story: string[] = [];
  let step = 0;
  /** Each record by `createdAtMs`: its first state, who made it, what the owner changed, who registered on it. */
  const records = new Map<
    number,
    { startBinding: string; byOwner: boolean; ownerChanged: boolean; registered: Array<{ at: number; who: string }> }
  >();
  const gone: Array<{ at: number; id: number }> = [];
  let last: PairedDevice | undefined;
  const byToken = new Map<string, number>();
  let ownerRemovals = 0;
  let undoFailed = false;

  try {
    const start = pick(["no record", "paired", "bound"] as const);
    if (start !== "no record") {
      last = await pairForTest(store, DEVICE);
      if (start === "bound") {
        await store.bindPairedDeviceToPlatformDevice(DEVICE, EARLIER);
        last = (await store.getPairedDevice(DEVICE)) ?? undefined;
      }
      const startBinding = person(last?.platformSignIn);
      records.set(last!.createdAtMs, { startBinding, byOwner: true, ownerChanged: false, registered: [] });
    }
    story.push(start);

    files.pause = pause;
    files.failure = () => (kind.writesFail && random() < 0.08 ? (random() < 0.5 ? "before" : "after") : undefined);
    files.onPairedSaved = (paired) => {
      step += 1;
      const now = paired[DEVICE];
      const by = writer.getStore();
      const was = last && records.get(last.createdAtMs);
      if (by === "undo" && last && !now) {
        if (was!.byOwner || was!.ownerChanged || was!.registered.length > 0) {
          problems.push("the undo removed a record that was not only theirs");
        }
      } else if (by === "undo" && last && now) {
        const rest = (record: PairedDevice) => JSON.stringify({ ...record, platformSignIn: undefined });
        if (rest(last) !== rest(now)) {
          problems.push("the undo changed more than the binding");
        }
      }
      if (last && last.createdAtMs !== now?.createdAtMs) {
        gone.push({ at: step, id: last.createdAtMs });
      }
      if (now && !records.has(now.createdAtMs)) {
        const startBinding = person(now.platformSignIn);
        records.set(now.createdAtMs, { startBinding, byOwner: false, ownerChanged: false, registered: [] });
      }
      // A save of the store that leaves this record as it was is no change to it.
      if (by === "owner" && now && JSON.stringify(now) !== JSON.stringify(last)) {
        records.get(now.createdAtMs)!.ownerChanged = true;
      }
      Object.values(now?.tokens ?? {}).forEach((entry) => byToken.set(entry.token, now.createdAtMs));
      last = now;
    };

    const signIn = async (who: PlatformSignInBinding, end: (typeof ENDS)[number]) => {
      await pause();
      const mine = await writes.joinPlatformSignIns(DEVICE);
      try {
        await pause();
        if (end === "at once") {
          return;
        }
        if (!(await store.getPairedDevice(DEVICE))) {
          await pause();
          await pairForTest(store, DEVICE, mine.onWrite);
        }
        await pause();
        if (end === "after pairing") {
          return;
        }
        const bound = await mine.bind(who);
        if (!bound.ok) {
          // A pairing whose save fails halfway uses up the request and makes no record, so another one can find none.
          if (!kind.ownerActs && !kind.writesFail) {
            problems.push(`a sign-in was refused: ${bound.reason}`);
          }
          return;
        }
        const boundRecord = last?.createdAtMs;
        await pause();
        if (end === "after binding") {
          return;
        }
        await store.ensureDeviceToken({ deviceId: DEVICE, role: "operator", scopes: SCOPES, onWrite: mine.onWrite });
        await pause();
        if (end !== "connects") {
          return;
        }
        mine.registered();
        records.get(boundRecord ?? Number.NaN)?.registered.push({ at: step, who: person(who) });
      } catch {
        // A write that failed: the sign-in is refused.
      } finally {
        await writer
          .run("undo", () => mine.leave())
          .catch(() => {
            undoFailed = true;
          });
      }
    };

    const owner = async (act: (typeof OWNER_ACTS)[number]) => {
      for (let left = 3; left > 0; left -= 1) {
        await pause();
      }
      if (act === "forgets" || act === "pairs again") {
        ownerRemovals += (await store.removePairedDevice(DEVICE, undefined, { revoke: false })) ? 1 : 0;
      }
      let changed: number | undefined;
      if (act === "pairs again") {
        // A sign-in may have paired it again first; then this approval is the owner's change to that record.
        changed = (await pairForTest(store, DEVICE))?.createdAtMs;
      } else if (act === "revokes") {
        changed = byToken.get((await store.revokeDeviceToken({ deviceId: DEVICE, role: "operator" }))?.token ?? "");
      } else if (act === "rotates") {
        const rotated = await store.rotateDeviceToken({ deviceId: DEVICE, role: "operator" });
        changed = rotated.ok ? byToken.get(rotated.entry.token) : undefined;
      } else if (act === "renames") {
        const renamed = await store.setPairedDeviceLabel(DEVICE, "The owner's phone");
        changed = renamed?.status === "renamed" ? last?.createdAtMs : undefined;
      }
      const record = records.get(changed ?? Number.NaN);
      if (record) {
        record.ownerChanged = true;
      }
    };

    const running = Array.from({ length: 2 + Math.floor(random() * 2) }, async () => {
      const who = pick(PEOPLE);
      const end = pick(ENDS);
      story.push(`${person(who)} ${end}`);
      await signIn(who, end);
    });
    let ownerFailed = false;
    if (kind.ownerActs) {
      const act = pick(OWNER_ACTS);
      story.push(`the owner ${act}`);
      running.push(
        writer
          .run("owner", () => owner(act))
          .catch(() => {
            ownerFailed = true;
          }),
      );
    }
    await Promise.all(running);

    if (writes.countDevicesSigningInForTest() !== 0) {
      problems.push("the shared entry is still there");
    }
    if (undoFailed || ownerFailed) {
      // Its own write failed, so what it leaves is not decided by the rule.
      return { problems, story: story.join(", "), judged: false };
    }
    const wrongRemovals = gone.filter(({ at, id }) => {
      const record = records.get(id)!;
      return record.byOwner || record.ownerChanged || record.registered.some((one) => one.at < at);
    });
    if (wrongRemovals.length > ownerRemovals) {
      problems.push("a record was removed that the sign-ins did not make, or that was in use");
    }
    if (last) {
      const record = records.get(last.createdAtMs)!;
      if (!record.byOwner && !record.ownerChanged && record.registered.length === 0) {
        problems.push("a record only failed sign-ins made is still there");
      }
      const allowed = record.registered.length > 0 ? record.registered.map((one) => one.who) : [record.startBinding];
      if (!allowed.includes(person(last.platformSignIn))) {
        problems.push(`bound to ${person(last.platformSignIn)}, expected ${allowed.join(" or ")}`);
      }
    }
    return { problems, story: story.join(", "), judged: true };
  } finally {
    Date.now = realNow;
  }
}
