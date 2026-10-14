import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The wire shape of `exec.approvals.get`, pinned.
 *
 * A hygiene census reads this method every release and compares the answer
 * with the previous one, so the payload is a contract: an absent `defaults` or
 * `agents` section is `{}`, never `null` and never missing, and the same file
 * must give the same answer however many times it is read. The 0.3.202
 * shakedown reported `defaults null / agents null` and a moved hash; the read
 * shape had not changed (nothing had touched this handler since the rename),
 * the census script had started reading `defaults` off the payload root
 * instead of off `payload.file`. This test makes the real shape falsifiable so
 * the next such report can be settled from the suite rather than from git.
 */

type Payload = {
  path: string;
  exists: boolean;
  hash: string;
  file: { version: number; socket?: unknown; defaults?: unknown; agents?: unknown };
};

let tempHome = "";
const originalPlayerOneHome = process.env.PLAYER_ONE_HOME;

// oxlint-disable-next-line typescript/no-explicit-any
let execApprovalsHandlers: any;

beforeEach(async () => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-approvals-shape-"));
  process.env.PLAYER_ONE_HOME = tempHome;
  ({ execApprovalsHandlers } = await import("./exec-approvals.js"));
});

afterEach(() => {
  if (originalPlayerOneHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = originalPlayerOneHome;
  }
  fs.rmSync(tempHome, { recursive: true, force: true });
});

function get(): Payload {
  let payload: Payload | undefined;
  let failure: unknown;
  execApprovalsHandlers["exec.approvals.get"]({
    params: {},
    respond: (ok: boolean, result: unknown, error: unknown) => {
      if (ok) {
        payload = result as Payload;
      } else {
        failure = error;
      }
    },
  });
  if (!payload) {
    throw new Error(`exec.approvals.get refused: ${JSON.stringify(failure)}`);
  }
  return payload;
}

/** What a caller over the wire actually receives, undefined members dropped. */
function overTheWire(payload: Payload): Payload {
  return JSON.parse(JSON.stringify(payload)) as Payload;
}

describe("exec.approvals.get wire shape", () => {
  it("reports an absent defaults or agents section as {}, not null and not missing", () => {
    const wire = overTheWire(get());

    expect(wire.file.defaults).toEqual({});
    expect(wire.file.agents).toEqual({});
    expect(wire.file.defaults).not.toBeNull();
    expect(wire.file.agents).not.toBeNull();
    expect(Object.hasOwn(wire.file, "defaults")).toBe(true);
    expect(Object.hasOwn(wire.file, "agents")).toBe(true);

    // The sections are under `file`. The census that read them off the payload
    // root got `null` on every build, which is what N5 actually recorded.
    expect(Object.hasOwn(wire, "defaults")).toBe(false);
    expect(Object.hasOwn(wire, "agents")).toBe(false);
  });

  it("gives the same file the same hash and the same payload on every read", () => {
    const first = overTheWire(get());
    const filePath = first.path;
    const afterFirst = fs.readFileSync(filePath, "utf8");
    const mtimeAfterFirst = fs.statSync(filePath).mtimeMs;

    const second = overTheWire(get());
    const third = overTheWire(get());

    expect(second.hash).toBe(first.hash);
    expect(third.hash).toBe(first.hash);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(JSON.stringify(third)).toBe(JSON.stringify(first));

    // A read is a read: the census watches this file for exec-policy writes.
    expect(fs.readFileSync(filePath, "utf8")).toBe(afterFirst);
    expect(fs.statSync(filePath).mtimeMs).toBe(mtimeAfterFirst);
  });

  it("never returns the approval socket token", () => {
    const wire = overTheWire(get());
    const socket = wire.file.socket as { path?: string; token?: string } | undefined;

    expect(socket?.path).toBeTruthy();
    expect(socket?.token).toBeUndefined();
    expect(JSON.stringify(wire)).not.toContain("token");
  });
});
