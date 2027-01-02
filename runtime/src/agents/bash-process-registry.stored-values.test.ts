import { beforeEach, describe, expect, it, vi } from "vitest";
import { scrubExactValues } from "../vault/exact-scrub.js";
import {
  addSession,
  appendOutput,
  drainSession,
  flushPendingOutput,
  markExited,
  type ProcessSession,
  readableOutput,
  resetProcessRegistryForTests,
  shownTail,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { createProcessTool } from "./bash-tools.process.js";

// What `process log` looks for when it is read: the values below.
vi.mock("./tool-result-mask/secrets.js", () => ({
  vaultAnswered: () => true,
  maskableSecrets: async () => VALUES.map((value) => ({ name: "Sample", value })),
}));

/**
 * A command's output arrives in pieces, and every reader (a poll, the log, the live view, the final result) hides the
 * stored values it finds whole. So a value that is still arriving waits, and nothing else does.
 */

// Made-up values, stored nowhere, of different lengths.
const LONG = ["made", "up", "value", "0123456789"].join("-");
const SHORT = ["other", "made", "up", "1"].join("-");
const PEM = ["-----BEGIN SAMPLE-----", "q7Lm".repeat(16), "-----END SAMPLE-----"].join("\n");
const VALUES = [PEM, LONG, SHORT];

function session(overrides: Partial<ProcessSession> = {}): ProcessSession {
  return {
    maxOutputChars: 100_000,
    aggregated: "",
    tail: "",
    totalOutputChars: 0,
    truncated: false,
    pendingStdout: [],
    pendingStderr: [],
    storedValues: VALUES,
    ...overrides,
  } as unknown as ProcessSession;
}

/** What a reader shows of one text: each whole stored value hidden. */
const hidden = (text: string) => scrubExactValues(text, VALUES, "[masked]").text;
const count = (text: string) => text.split("[masked]").length - 1;
/** Whether any 8 characters of a stored value stand in `text`. */
const showsPart = (text: string) =>
  VALUES.some((value) =>
    Array.from({ length: value.length - 7 }, (_, at) => value.slice(at, at + 8)).some((part) => text.includes(part)),
  );

describe("stored values in a command's output", () => {
  it.each([
    ["alone", LONG],
    ["with text around it", `got ${LONG} back\n`],
    ["at the very end", `got ${LONG}`],
    ["two of different length", `${SHORT} then ${LONG} then ${SHORT}\n`],
    ["over several lines", `key:\n${PEM}\ndone\n`],
  ])("stay hidden over two polls, wherever the output is split: %s", (_what, text) => {
    for (let cut = 1; cut < text.length; cut += 1) {
      const s = session();
      appendOutput(s, "stdout", text.slice(0, cut));
      const first = drainSession(s).stdout;
      appendOutput(s, "stdout", text.slice(cut));
      const second = drainSession(s).stdout;
      flushPendingOutput(s);
      const rest = drainSession(s).stdout;
      // Each poll is checked alone. At most the first few characters of a value stand before its mask.
      const shown = hidden(first) + hidden(second) + hidden(rest);
      expect(showsPart(shown), `split at ${cut}`).toBe(false);
      expect(count(shown), `split at ${cut}`).toBe(count(hidden(text)));
      // Nothing is lost: the kept output is what the command printed.
      expect(s.aggregated, `split at ${cut}`).toBe(text);
    }
  });

  it("gives ordinary output on at once and unchanged, a prompt without a line end included", () => {
    const s = session();
    const pieces = ["Building 1 of 3\n", "Continue? [y/N] ", "50%", "\r100%\n", "Password: "];
    for (const piece of pieces) {
      appendOutput(s, "stdout", piece);
      expect(drainSession(s).stdout).toBe(piece);
    }
    expect(s.aggregated).toBe(pieces.join(""));
  });

  it("shows a prompt whole when its end could begin a stored value, and doesn't repeat that end", () => {
    const s = session();
    const prompt = `Name of the ${LONG.slice(0, 3)}`;
    appendOutput(s, "stdout", prompt);
    expect(shownTail(s)).toBe(prompt);
    expect(readableOutput(s)).toBe(prompt);
    expect(drainSession(s).stdout).toBe(prompt);
    expect(drainSession(s).stdout).toBe("");
    appendOutput(s, "stdout", "\nthanks\n");
    expect(drainSession(s).stdout).toBe("\nthanks\n");
    expect(s.aggregated).toBe(`${prompt}\nthanks\n`);
  });

  it("gives a value out whole when its first characters were already shown", () => {
    const s = session();
    appendOutput(s, "stdout", `got ${LONG.slice(0, 1)}`);
    expect(drainSession(s).stdout).toBe(`got ${LONG.slice(0, 1)}`);
    appendOutput(s, "stdout", LONG.slice(1, 5));
    expect(drainSession(s).stdout).toBe(LONG.slice(1, 5));
    appendOutput(s, "stdout", `${LONG.slice(5)} back\n`);
    expect(drainSession(s).stdout).toBe(`${LONG} back\n`);
  });

  it("gives out the start of a value that never came when the command ends", () => {
    const s = session();
    appendOutput(s, "stdout", `ends with ${LONG.slice(0, 9)}`);
    expect(drainSession(s).stdout).toBe("ends with ");
    flushPendingOutput(s);
    expect(drainSession(s).stdout).toBe(LONG.slice(0, 9));
    expect(s.aggregated).toBe(`ends with ${LONG.slice(0, 9)}`);
  });

  it("keeps the two streams apart", () => {
    const s = session();
    appendOutput(s, "stdout", LONG.slice(0, 9));
    appendOutput(s, "stderr", "warning\n");
    appendOutput(s, "stdout", `${LONG.slice(9)}\n`);
    expect(drainSession(s)).toEqual({ stdout: `${LONG}\n`, stderr: "warning\n" });
  });

  it("shows the last of the output with stored values hidden, one that starts before the tail included", () => {
    const s = session();
    appendOutput(s, "stdout", `start ${LONG} `);
    expect(shownTail(s)).toBe("start [masked] ");
    // The tail is 2,000 characters: this puts its start in the middle of the value.
    appendOutput(s, "stdout", "x".repeat(2_000 - 10));
    expect(shownTail(s)).not.toContain(LONG.slice(-8));
    expect(shownTail(s).endsWith("x".repeat(1_000))).toBe(true);
  });
});

describe("output kept as it was written", () => {
  const LINK_VALUE = ["Zq7Wx9Pk", "2Lm4Nb6V", "c8Xa1Sd3"].join("");
  const query = new URLSearchParams({
    // No eight digits in a row as in LONG.
    client_id: ["908172635445-", "g1h2j3k4m5n6p7q8r9s0", ".apps.googleusercontent.com"].join(""),
    redirect_uri: "http://localhost:51121/oauth-callback",
    code_challenge: "Ch1a2B3g4H5j6K7m8N9p0q1R2s3T4u5v6W7x8Y9z0A1",
    state: "St9z8Y7x6W5v4U3t2S1r0q9P8n7M6k5j4H3g2F1e0D9",
    token: LINK_VALUE,
  }).toString();
  const link = `https://accounts.example.test/o/oauth2/v2/auth?${query}`;
  const text = `Open this to sign in:\n${link}\nthen paste ${LONG}\n`;

  it("gives a sign-in link whole in a poll and in the log, and a stored value beside it stays hidden", () => {
    for (let cut = 1; cut < text.length; cut += 7) {
      const s = session({ asWritten: true });
      appendOutput(s, "stdout", text.slice(0, cut));
      const first = drainSession(s).stdout;
      appendOutput(s, "stdout", text.slice(cut));
      const shown = hidden(first) + hidden(drainSession(s).stdout);
      expect(shown, `split at ${cut}`).toContain(link);
      expect(showsPart(shown), `split at ${cut}`).toBe(false);
      expect(s.aggregated).toBe(text);
    }
  });

  it("hides what looks like a key where it isn't kept as written", () => {
    const s = session();
    appendOutput(s, "stdout", text);
    expect(s.aggregated).not.toContain(LINK_VALUE);
  });
});

describe("a cut of a command's output", () => {
  const CAP = 100;
  // Each puts the cut at another place of the value, and the value is found whole or not at all.
  const places = Array.from({ length: LONG.length - 1 }, (_, at) => at + 1);

  it("of the kept output leaves out a stored value that runs across it", () => {
    for (const at of places) {
      const s = session({ maxOutputChars: CAP });
      appendOutput(s, "stdout", `${"a".repeat(50)}${LONG}${"b".repeat(CAP - at)}`);
      expect(showsPart(hidden(s.aggregated)), `${at}`).toBe(false);
      expect(s.aggregated.endsWith("b".repeat(CAP - at)), `${at}`).toBe(true);
      expect(s.truncated).toBe(true);
    }
  });

  it("of the kept head leaves out the value, and nothing is added after it", () => {
    for (const at of places) {
      const s = session({ maxOutputChars: CAP, retainHead: true });
      appendOutput(s, "stdout", `${"a".repeat(CAP - at)}${LONG} more\n`);
      appendOutput(s, "stdout", "later\n");
      expect(s.aggregated, `${at}`).toBe("a".repeat(CAP - at));
    }
  });

  it("of what waits for a poll leaves out the value, in one piece and in several", () => {
    for (const at of places) {
      const one = session({ pendingMaxOutputChars: CAP });
      appendOutput(one, "stdout", `${"a".repeat(50)}${LONG}${"b".repeat(CAP - at)}`);
      expect(showsPart(hidden(drainSession(one).stdout)), `one piece, ${at}`).toBe(false);

      const several = session({ pendingMaxOutputChars: CAP });
      appendOutput(several, "stdout", `${"a".repeat(50)}${LONG}.`);
      appendOutput(several, "stdout", "b".repeat(CAP - at));
      const polled = drainSession(several).stdout;
      expect(showsPart(hidden(polled)), `several, ${at}`).toBe(false);
      expect(polled.endsWith("b".repeat(CAP - at)), `several, ${at}`).toBe(true);
    }
  });

  describe("by the process tool", () => {
    beforeEach(() => {
      resetProcessRegistryForTests();
    });

    async function finishedRun(output: string, args: Record<string, unknown>) {
      const s = createProcessSessionFixture({
        id: "run-1",
        command: "sample",
        maxOutputChars: 100_000,
        backgrounded: true,
      });
      s.storedValues = VALUES;
      addSession(s);
      appendOutput(s, "stdout", output);
      markExited(s, 0, null, "completed");
      const result = await createProcessTool().execute("call-1", { sessionId: "run-1", ...args });
      return hidden(JSON.stringify(result).replaceAll("\\n", "\n"));
    }

    it.each(["poll", "list"])("for the end of a finished command: %s", async (action) => {
      const shown = await finishedRun(`${LONG}${"b".repeat(2_000 - 10)}`, { action });
      expect(showsPart(shown)).toBe(false);
      expect(shown).toContain("b".repeat(100));
    });

    it.each([
      ["starting in it", { offset: 2, limit: 3 }, "after"],
      ["ending in it", { offset: 0, limit: 2 }, "before"],
      ["holding it", { offset: 0, limit: 10 }, "[masked]"],
    ])("for a log window %s", async (_what, window, kept) => {
      const shown = await finishedRun(`before\n${PEM}\nafter\n`, { action: "log", ...window });
      expect(showsPart(shown)).toBe(false);
      expect(shown).toContain(kept);
    });
  });
});
