/**
 * What platform sign-ins write for a device before they are registered, and taking it back when they fail.
 *
 * A phone that times out reconnects at once, so sign-ins of one device can overlap, and a later one reads what an
 * earlier one wrote. They share one entry per device while any of them runs. It keeps, per paired record, the binding
 * from before them (or of the last one registered since), so whichever fails, in any order, that is what goes back.
 * A record they made is removed only when the last of them is out.
 *
 * The store tells every write and asks for the undo under its own lock, so a record is judged as it is at that moment.
 * One that was removed and paired again is another record (`createdAtMs`) and stays, as does one changed by anyone else.
 */

import {
  undoPlatformSignInWrites,
  type OnRecordWrite,
  type PairedDevice,
  type PlatformSignInBinding,
  type PlatformSignInUndo,
} from "../../../infra/device-pairing.js";
import {
  bindPairedDeviceToPlatform,
  type PlatformDeviceBindingResult,
} from "../../../infra/platform-device-binding.js";
import { withTimeout } from "../../../infra/timeout.js";

/** An undo is given up after this long, well inside the handshake limit, so a sign-in waiting for it can go on. */
export const PLATFORM_UNDO_TIMEOUT_MS = 5_000;

type RecordWrites = {
  /** They paired it, and nobody else has changed it or registered on it since. */
  made: boolean;
  /** `ownedFields` after each of their writes, landed or not. */
  states: Set<string>;
  /** The binding to go back to, null for none. */
  before: PlatformSignInBinding | null;
  written: PlatformSignInBinding[];
};
type Bound = { createdAtMs: number; binding: PlatformSignInBinding };
type DeviceSignIns = {
  /** The running sign-ins, each with what it bound, in the order they bound. */
  running: Map<object, Bound | null>;
  /** By the record's `createdAtMs`. */
  records: Map<number, RecordWrites>;
  undosRunning: number;
  /** Settles once the undos started so far have ended; never rejects. */
  undosEnded: Promise<unknown>;
};
const byDevice = new Map<string, DeviceSignIns>();

export function countDevicesSigningInForTest(): number {
  return byDevice.size;
}

const same = (a: PlatformSignInBinding | null, b: PlatformSignInBinding | null) =>
  a?.deviceId === b?.deviceId && a?.subject === b?.subject;

/** What an owner, or another connection, changes on a record: its approval, its given name and its tokens. */
function ownedFields(record: PairedDevice): string {
  const tokens = Object.values(record.tokens ?? {}).map((entry) => [
    entry.role,
    entry.token,
    entry.scopes,
    entry.revokedAtMs ?? null,
  ]);
  return JSON.stringify([record.approvedAtMs, record.labelNumbered ? null : (record.label ?? null), tokens]);
}

/** What the record needs now, given the sign-ins still running. */
function decideUndo({ running, records }: DeviceSignIns, record: PairedDevice): PlatformSignInUndo {
  const writes = records.get(record.createdAtMs);
  if (!writes) {
    return undefined;
  }
  if (writes.made && running.size === 0 && writes.states.has(ownedFields(record))) {
    return "remove";
  }
  const current = record.platformSignIn ?? null;
  const lastBound = [...running.values()].findLast((bound) => bound?.createdAtMs === record.createdAtMs);
  const binding = lastBound?.binding ?? writes.before;
  const isTheirs = writes.written.some((written) => same(written, current));
  return isTheirs && !same(binding, current) ? { binding } : undefined;
}

/** Joins before the paired record is read, once any undo already running for the device has ended. */
export async function joinPlatformSignIns(deviceId: string) {
  const signIns: DeviceSignIns = byDevice.get(deviceId) ?? {
    running: new Map(),
    records: new Map(),
    undosRunning: 0,
    undosEnded: Promise.resolve(),
  };
  byDevice.set(deviceId, signIns);
  const { running, records } = signIns;
  const self = {};
  running.set(self, null);
  const dropWhenDone = () => {
    if (running.size === 0 && signIns.undosRunning === 0) {
      byDevice.delete(deviceId);
    }
  };
  /** Goes with every write this sign-in makes to the record. */
  const onWrite: OnRecordWrite = (was, now) => {
    const writes: RecordWrites = records.get(now.createdAtMs) ?? {
      made: !was,
      states: new Set(),
      before: was?.platformSignIn ?? null,
      written: [],
    };
    writes.made = writes.made && (!was || writes.states.has(ownedFields(was)));
    writes.states.add(ownedFields(now));
    records.set(now.createdAtMs, writes);
  };
  await signIns.undosEnded;
  return {
    onWrite,
    /** Binds the record. `previous` is the binding from before all the sign-ins running with this one. */
    bind: async (binding: PlatformSignInBinding): Promise<PlatformDeviceBindingResult> => {
      const result = await bindPairedDeviceToPlatform({
        deviceId,
        binding,
        onWrite: (was, now) => {
          onWrite(was, now);
          records.get(now.createdAtMs)?.written.push(binding);
          running.delete(self);
          running.set(self, { createdAtMs: now.createdAtMs, binding });
        },
      });
      const bound = running.get(self);
      const writes = bound ? records.get(bound.createdAtMs) : undefined;
      return result.ok && writes ? { ...result, previous: writes.before } : result;
    },
    /** This sign-in is registered: from here on the others go back to its binding, and the record stays. */
    registered: (): void => {
      const bound = running.get(self);
      const writes = bound ? records.get(bound.createdAtMs) : undefined;
      if (bound && writes) {
        writes.made = false;
        writes.before = bound.binding;
      }
      running.delete(self);
      dropWhenDone();
    },
    /** This sign-in has ended. Does nothing for one that is registered, or that has left. */
    leave: async (): Promise<void> => {
      if (!running.delete(self)) {
        return;
      }
      if (records.size === 0) {
        dropWhenDone();
        return;
      }
      // An undo given up at its deadline does nothing if the store gets to it later: others may rely on the record.
      const undo = withTimeout(
        async (signal) =>
          await undoPlatformSignInWrites(deviceId, (record) =>
            signal.aborted ? undefined : decideUndo(signIns, record),
          ),
        { timeoutMs: PLATFORM_UNDO_TIMEOUT_MS, label: "undoing a platform sign-in" },
      );
      signIns.undosRunning += 1;
      signIns.undosEnded = Promise.allSettled([signIns.undosEnded, undo]);
      try {
        await undo;
      } finally {
        signIns.undosRunning -= 1;
        dropWhenDone();
      }
    },
  };
}
