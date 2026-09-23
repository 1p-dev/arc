/**
 * The zone agents are told: the card's, else the browser's hint, never the
 * server's. The hint is strict like every write, and survives a restart.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../test-helpers/state-dir-env.js";
import {
  OPERATOR_TIME_ZONE_HINT_FILENAME,
  readOperatorTimeZoneHint,
  registerOperatorCardTimeZoneReader,
  resetOperatorTimeZoneForTests,
  resolveOperatorTimeZone,
  setOperatorTimeZoneHint,
} from "./operator-time-zone.js";

let snapshot: ReturnType<typeof snapshotStateDirEnv>;
let stateDir: string;

beforeEach(() => {
  snapshot = snapshotStateDirEnv();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "operator-tz-"));
  setStateDirEnv(stateDir);
  resetOperatorTimeZoneForTests();
});

afterEach(() => {
  resetOperatorTimeZoneForTests();
  restoreStateDirEnv(snapshot);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("resolveOperatorTimeZone", () => {
  it("answers nothing at all with neither a card zone nor a hint: never the server's zone", () => {
    expect(resolveOperatorTimeZone()).toBeUndefined();
  });

  it("answers the browser's hint, marked as a hint, while the card has no zone", () => {
    registerOperatorCardTimeZoneReader(() => undefined);
    setOperatorTimeZoneHint("Europe/Malta");
    expect(resolveOperatorTimeZone()).toEqual({ timeZone: "Europe/Malta", source: "hint" });
  });

  it("answers the card's zone over the hint", () => {
    setOperatorTimeZoneHint("Europe/Malta");
    registerOperatorCardTimeZoneReader(() => "America/New_York");
    expect(resolveOperatorTimeZone()).toEqual({ timeZone: "America/New_York", source: "card" });
  });

  it("falls back to the hint when the card cannot be read this turn", () => {
    setOperatorTimeZoneHint("Europe/Malta");
    registerOperatorCardTimeZoneReader(() => {
      throw new Error("database is locked");
    });
    expect(resolveOperatorTimeZone()).toEqual({ timeZone: "Europe/Malta", source: "hint" });
  });
});

describe("the browser's hint", () => {
  it("is refused and not stored when it is not a canonical name", () => {
    setOperatorTimeZoneHint("Europe/Malta");
    const refused = setOperatorTimeZoneHint("CET");
    expect(refused).toMatchObject({ ok: false, code: "invalid_timezone" });
    expect(readOperatorTimeZoneHint()).toBe("Europe/Malta");
    const stored = JSON.parse(fs.readFileSync(path.join(stateDir, OPERATOR_TIME_ZONE_HINT_FILENAME), "utf8"));
    expect(stored.timeZone).toBe("Europe/Malta");
  });

  it("survives a restart through its file, and is written only when it changes", () => {
    setOperatorTimeZoneHint("Asia/Tokyo");
    const file = path.join(stateDir, OPERATOR_TIME_ZONE_HINT_FILENAME);
    const firstWrite = fs.statSync(file).mtimeMs;
    fs.utimesSync(file, new Date(0), new Date(0));
    setOperatorTimeZoneHint("Asia/Tokyo");
    expect(fs.statSync(file).mtimeMs).toBe(0);
    expect(firstWrite).toBeGreaterThan(0);
    // A new process: nothing in memory, the file answers.
    resetOperatorTimeZoneForTests();
    expect(readOperatorTimeZoneHint()).toBe("Asia/Tokyo");
  });

  it("ignores a hint file holding a name this runtime does not accept", () => {
    fs.writeFileSync(path.join(stateDir, OPERATOR_TIME_ZONE_HINT_FILENAME), JSON.stringify({ timeZone: "CET" }));
    expect(readOperatorTimeZoneHint()).toBeUndefined();
    expect(resolveOperatorTimeZone()).toBeUndefined();
  });
});
