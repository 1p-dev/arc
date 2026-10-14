import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureChatTrashProof, type ChatTrashProofSnapshotV1 } from "./chat-trash-proof.js";

/**
 * The proof is minted for a reader that canonicalises, and these pin that it is.
 *
 * `passthrough-reaper` realpaths the store directory and then refuses any
 * variant whose realpath differs from the path recorded in the proof. A proof
 * minted through a compatibility symlink (`~/.openclaw -> .easy`) with lexical
 * paths would make that comparison permanently unequal -- honest paths, no
 * attacker, and reaping stops with nothing logged. It does not, and the reason
 * is one line in a distant helper: `resolvePathWithinSessionsDir`
 * (`src/config/sessions/paths.ts`) realpaths the sessions directory before
 * joining the filename, so every candidate this module records is already
 * canonical. Nothing else guarded that; the property was incidental. These pins
 * make it explicit, so an edit that drops the realpath there fails here rather
 * than in the field. The reaper half is in
 * `platform-tests/unit/passthrough-reaper.test.ts`.
 */

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const CREATED_AT = "2026-07-18T12:00:00.000Z";

type Fixture = {
  realSessionsDir: string;
  spelledSessionsDir: string;
  spelledStorePath: string;
};

let root = "";
let originalEnvironment: Record<string, string | undefined>;

function writeTranscript(filePath: string, sessionId: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({ type: "session", version: 1, id: sessionId, timestamp: CREATED_AT })}\n`,
    "utf8",
  );
}

/** A home holding `.easy` plus the `.openclaw` compatibility link onto it. */
function createReHomedInstall(options: { symlinked: boolean }): Fixture {
  const home = path.join(root, "home");
  const realState = path.join(home, ".1p");
  fs.mkdirSync(realState, { recursive: true });
  // Relative, exactly as the compatibility link on a re-homed install is written.
  fs.symlinkSync(".1p", path.join(home, ".1p"));
  const spelledState = options.symlinked ? path.join(home, ".1p") : realState;
  const realSessionsDir = path.join(realState, "agents", "main", "sessions");
  const spelledSessionsDir = path.join(spelledState, "agents", "main", "sessions");
  fs.mkdirSync(realSessionsDir, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = spelledState;
  process.env.PLAYER_ONE_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return {
    realSessionsDir,
    spelledSessionsDir,
    spelledStorePath: path.join(spelledSessionsDir, "sessions.json"),
  };
}

function capture(fixture: Fixture): ChatTrashProofSnapshotV1 {
  return captureChatTrashProof({
    sessionKey: "agent:main:aa:symlinked-state",
    agentId: "main",
    currentSessionId: SESSION_ID,
    storePath: fixture.spelledStorePath,
  });
}

beforeEach(() => {
  // Realpathed: on a host whose temp directory is itself a symlink the fixture
  // would otherwise prove the platform rather than the code.
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-trash-proof-symlinked-")));
  originalEnvironment = {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
});

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

const runOnPosix = it.runIf(process.platform !== "win32");

describe("chat trash proof minted through a symlinked state directory", () => {
  runOnPosix("records paths a canonicalising reader can match", () => {
    const fixture = createReHomedInstall({ symlinked: true });
    const transcriptPath = path.join(fixture.realSessionsDir, `${SESSION_ID}.jsonl`);
    writeTranscript(transcriptPath, SESSION_ID);

    const snapshot = capture(fixture);

    const variant = snapshot.generations[0]?.variants[0];
    expect(variant?.kind).toBe("live");
    expect(snapshot.lineageStatus).toBe("complete");
    // The reaper's predicate, verbatim: realpath(recorded) === resolve(recorded).
    expect(fs.realpathSync(variant.path)).toBe(path.resolve(variant.path));
    expect(variant.path).toBe(transcriptPath);
    // And the candidate for the store's own sessions directory, which the reaper
    // checks against the realpathed store directory, is canonical for the same
    // reason. (Candidates in directories that do not exist -- the legacy config
    // home here -- keep their lexical spelling; the reaper skips a path it
    // cannot realpath rather than judging it unclean.)
    expect(snapshot.generations[0]?.candidatePaths).toContain(transcriptPath);
    expect(snapshot.generations[0]?.candidatePaths).not.toContain(
      path.join(fixture.spelledSessionsDir, `${SESSION_ID}.jsonl`),
    );
  });

  runOnPosix("records the same paths when nothing is symlinked (control)", () => {
    const fixture = createReHomedInstall({ symlinked: false });
    const transcriptPath = path.join(fixture.realSessionsDir, `${SESSION_ID}.jsonl`);
    writeTranscript(transcriptPath, SESSION_ID);

    const snapshot = capture(fixture);

    expect(snapshot.generations[0]?.variants[0]?.path).toBe(transcriptPath);
    expect(snapshot.lineageStatus).toBe("complete");
  });

  runOnPosix("still refuses a transcript that is itself a symlink", () => {
    // The basename is deliberately not resolved: a symlinked transcript must
    // stay spelled as the link so this refusal survives, and so a later reaper
    // renames the link rather than whatever it points at.
    const fixture = createReHomedInstall({ symlinked: true });
    const target = path.join(root, "elsewhere.jsonl");
    writeTranscript(target, SESSION_ID);
    fs.symlinkSync(target, path.join(fixture.realSessionsDir, `${SESSION_ID}.jsonl`));

    const snapshot = capture(fixture);

    expect(snapshot.generations[0]?.variants).toEqual([]);
    expect(snapshot.lineageStatus).toBe("probe_error");
    expect(snapshot.probeErrors.map((probe) => probe.operation)).toContain("stat");
  });

  runOnPosix("probes an absent transcript at the canonical spelling", () => {
    // A candidate whose leaf is missing but whose directory exists still gets the
    // canonical spelling: recording it lexically would leave the same mixed
    // comparison one level down.
    const fixture = createReHomedInstall({ symlinked: true });

    const snapshot = capture(fixture);

    expect(snapshot.lineageStatus).toBe("current_absent");
    expect(snapshot.missing.map((probe) => probe.path)).toContain(
      path.join(fixture.realSessionsDir, `${SESSION_ID}.jsonl`),
    );
    expect(snapshot.missing.map((probe) => probe.path)).not.toContain(
      path.join(fixture.spelledSessionsDir, `${SESSION_ID}.jsonl`),
    );
  });
});
