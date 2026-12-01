import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CPU_PROFILE_MAX_DURATION_MS,
  isCpuProfileCaptureRunning,
  recordFinishedCapture,
  resetCpuProfileCaptureForTests,
  runningCpuProfileCapture,
  setCpuProfilesDirForTests,
  startCpuProfileCapture,
  stopCpuProfileCapture,
  replacePrivateDiagnosticFile,
  writePrivateDiagnosticFile,
  type EndedCapture,
} from "./cpu-profile-capture.js";

// T-e8fd9d525ea9: the operator's profile was written to /tmp under the gateway's umask (0664 on mai) and the slot
// was anonymous, so any stop ended anyone's capture. These pin the replacement: private from the first byte, a
// capture id, and a server-side time limit that cleans up after a lost client.

let root = "";
let dir = "";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cpu-capture-"));
  dir = path.join(root, "diagnostics", "cpu-profiles");
  setCpuProfilesDirForTests(dir);
});

afterEach(() => {
  resetCpuProfileCaptureForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

/** The operator's writer, as debug.ts wires it: the profile to the private dir, the outcome remembered. */
function writeProfile(ended: EndedCapture): void {
  try {
    const written = writePrivateDiagnosticFile(`cpu-${ended.id}.cpuprofile`, JSON.stringify(ended.profile));
    recordFinishedCapture({ id: ended.id, reason: ended.reason, elapsedMs: ended.elapsedMs, path: written });
  } catch (error) {
    recordFinishedCapture({ id: ended.id, reason: ended.reason, elapsedMs: ended.elapsedMs, error: String(error) });
  }
}

const mode = (p: string) => fs.statSync(p).mode & 0o777;

describe("the CPU profile capture slot", () => {
  it("writes the profile 0600 in a 0700 directory, whatever the umask", () => {
    for (const umask of [0o002, 0o000]) {
      const previous = process.umask(umask);
      try {
        const started = startCpuProfileCapture({ owner: "operator", onEnd: writeProfile });
        expect(started.ok).toBe(true);
        if (!started.ok) {
          return;
        }
        const stopped = stopCpuProfileCapture(started.id);
        expect(stopped.ok).toBe(true);
        if (!stopped.ok) {
          return;
        }
        const written = stopped.capture.path ?? "";
        expect(path.dirname(written)).toBe(dir);
        expect(mode(written)).toBe(0o600);
        expect(mode(dir)).toBe(0o700);
        expect(JSON.parse(fs.readFileSync(written, "utf8"))).toHaveProperty("nodes");
      } finally {
        process.umask(previous);
      }
    }
  });

  it("refuses a second start while one runs, and a stop with another id leaves it running", () => {
    const first = startCpuProfileCapture({ owner: "operator", onEnd: writeProfile });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    const second = startCpuProfileCapture({ owner: "steady-block", onEnd: writeProfile });
    expect(second).toMatchObject({ ok: false, code: "profile_already_running" });
    expect(stopCpuProfileCapture("someone-elses-id")).toMatchObject({ ok: false, code: "no_such_capture" });
    expect(runningCpuProfileCapture()?.id).toBe(first.id);
    expect(stopCpuProfileCapture(first.id).ok).toBe(true);
    expect(isCpuProfileCaptureRunning()).toBe(false);
  });

  it("ends a capture on its own at its time limit when the client is gone, and a late stop finds the file", async () => {
    const started = startCpuProfileCapture({ owner: "operator", maxDurationMs: 60, onEnd: writeProfile });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    // The client never calls stop.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(isCpuProfileCaptureRunning()).toBe(false);
    const late = stopCpuProfileCapture(started.id);
    expect(late).toMatchObject({ ok: true, capture: { id: started.id, reason: "time-limit" } });
    if (late.ok) {
      expect(mode(late.capture.path ?? "")).toBe(0o600);
    }
    // And the slot is free again.
    const next = startCpuProfileCapture({ owner: "operator", onEnd: writeProfile });
    expect(next.ok).toBe(true);
  });

  it("clamps the time limit to the server's maximum", () => {
    const started = startCpuProfileCapture({ owner: "operator", maxDurationMs: 10 * 60_000, onEnd: writeProfile });
    expect(started).toMatchObject({ ok: true, maxDurationMs: CPU_PROFILE_MAX_DURATION_MS });
  });

  it("frees the slot when the writer fails, leaves no partial file, and says why on stop", () => {
    // A planted symlink where the directory should be: the sink refuses it.
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.symlinkSync(root, dir);
    const started = startCpuProfileCapture({ owner: "operator", onEnd: writeProfile });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const stopped = stopCpuProfileCapture(started.id);
    expect(stopped.ok).toBe(true);
    if (stopped.ok) {
      expect(stopped.capture.path).toBeUndefined();
      expect(stopped.capture.error).toMatch(/not a real directory/);
    }
    expect(isCpuProfileCaptureRunning()).toBe(false);
    expect(fs.readdirSync(root).filter((name) => name.endsWith(".cpuprofile"))).toEqual([]);
  });

  it("frees the slot when the reader throws", () => {
    const started = startCpuProfileCapture({
      owner: "operator",
      onEnd: () => {
        throw new Error("reader failed");
      },
    });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    expect(stopCpuProfileCapture(started.id).ok).toBe(true);
    expect(isCpuProfileCaptureRunning()).toBe(false);
  });
});

describe("the private sink", () => {
  it("never writes through an existing name or a planted symlink", () => {
    const first = writePrivateDiagnosticFile("report.txt", "one");
    expect(() => writePrivateDiagnosticFile("report.txt", "two")).toThrow();
    expect(fs.readFileSync(first, "utf8")).toBe("one");
    const outside = path.join(root, "outside.txt");
    fs.symlinkSync(outside, path.join(dir, "planted.txt"));
    expect(() => writePrivateDiagnosticFile("planted.txt", "secret")).toThrow();
    expect(fs.existsSync(outside)).toBe(false);
  });

  it("replaces a fixed-name file privately, and replaces a planted symlink rather than writing through it", () => {
    const first = replacePrivateDiagnosticFile("context.txt", "one");
    expect(mode(first)).toBe(0o600);
    expect(replacePrivateDiagnosticFile("context.txt", "two")).toBe(first);
    expect(fs.readFileSync(first, "utf8")).toBe("two");
    const outside = path.join(root, "outside.txt");
    fs.writeFileSync(outside, "untouched");
    fs.rmSync(first);
    fs.symlinkSync(outside, first);
    replacePrivateDiagnosticFile("context.txt", "three");
    expect(fs.readFileSync(outside, "utf8")).toBe("untouched");
    expect(fs.lstatSync(first).isSymbolicLink()).toBe(false);
    expect(mode(first)).toBe(0o600);
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("removes a temporary file a crash left behind, once it is stale", () => {
    writePrivateDiagnosticFile("first.txt", "x");
    const stale = path.join(dir, ".context.txt.1.abcd.tmp");
    const fresh = path.join(dir, ".context.txt.2.efgh.tmp");
    fs.writeFileSync(stale, "half");
    fs.writeFileSync(fresh, "half");
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(stale, old, old);
    replacePrivateDiagnosticFile("context.txt", "whole");
    expect(fs.existsSync(stale)).toBe(false);
    // One still being written by a live writer is left alone.
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it("refuses a name that is not a plain file name", () => {
    expect(() => writePrivateDiagnosticFile("../escape.txt", "x")).toThrow(/plain file name/);
    expect(() => writePrivateDiagnosticFile(".hidden", "x")).toThrow(/plain file name/);
  });
});
