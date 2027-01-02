import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PROMPT_CAPTURE_LATEST_FILENAME,
  captureCacheKey,
  getLlmInputCache,
  isPromptCaptureEnabled,
  loadCaptureFromDisk,
  promptCaptureDir,
  saveCapturedToDisk,
  setLlmInputCapture,
  summariseTool,
  summariseTools,
  type CapturedLlmInput,
} from "../../runtime/src/agents/prompt-config/capture.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../runtime/src/config/io.js";

/**
 * CHUNK 13 PIN -- the prompt-capture store, which had NO unit coverage at all
 * before this file. Three consumers read it (the `llm_input` hook, the Observe
 * RPCs and `prompt-config.system-prompt`), and everything it holds is
 * operator-facing diagnostics: "what was actually sent to the model".
 *
 * Two properties this file now owns, both from the operator rulings of
 * 2026-09-14:
 *
 *  - the whole feature is OFF unless `diagnostics.promptCapture` is true. Off,
 *    nothing is written, nothing is cached and nothing is read back.
 *  - captures live under the AGENT'S STATE DIRECTORY
 *    (`<stateDir>/agents/<id>/prompt-capture/`), never in the workspace. The
 *    workspace is customer-visible file tree: Fold indexed the old location and
 *    cloud sync uploaded it.
 *
 * Two things here are load-bearing beyond the obvious round-trip:
 *
 *  - the cache is BOUNDED at 64 entries with oldest-write-first eviction. It
 *    was unbounded, and holding one ~200KB system prompt plus tool schemas per
 *    (agent, session) pair ever seen made it one of the three retainers behind
 *    the runtime heap-OOM restarts (private-repo/1p/plans/gateway-memory-retention/). One-shot
 *    session keys made it grow with uptime. Disk is the store; this is a cache,
 *    and an evicted entry must still be readable.
 *  - a capture is written to TWO paths, and the per-session one is what lets an
 *    operator inspect a specific session's prompt after another session has
 *    overwritten the agent-level "latest" file.
 *
 * The system-prompt INTERNING in `setLlmInputCapture` is deliberately not
 * asserted by identity: JavaScript string comparison is by value, so pooling
 * two equal strings into one is unobservable from a test. What IS asserted is
 * that pooling never changes the value it pools -- the property a refactor of
 * that code could actually break.
 */

let stateDir: string;
let workspace: string;
let captureDir: string;
const AGENT = "ada";
const savedEnv = new Map<string, string | undefined>();

function capture(overrides: Partial<CapturedLlmInput> = {}): CapturedLlmInput {
  return {
    systemPrompt: "you are a helpful agent",
    userPrompt: "hello",
    historyCount: 3,
    provider: "anthropic",
    model: "claude-opus-4-8",
    imagesCount: 0,
    tools: [{ name: "read", description: "read a file", schema: { type: "object" } }],
    capturedAt: 1_700_000_000_000,
    sessionKey: null,
    inputTokens: null,
    outputTokens: null,
    ...overrides,
  };
}

function sessionFilePath(sessionKey: string): string {
  const hashed = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 32);
  return path.join(captureDir, `${hashed}.json`);
}

function latestFilePath(): string {
  return path.join(captureDir, PROMPT_CAPTURE_LATEST_FILENAME);
}

/** Turn the feature on (or off) the way the runtime sees it: the config snapshot. */
function setSwitch(enabled: boolean): void {
  setRuntimeConfigSnapshot({ diagnostics: { promptCapture: enabled } } as never);
}

/**
 * Wait for `saveCapturedToDisk`, which is deliberately fire-and-forget: it
 * resolves the workspace, mkdirs and writes, all real I/O, so draining the
 * microtask queue is not enough. Poll for the caller's own condition instead of
 * sleeping a guessed interval.
 */
async function settled(until: () => boolean = () => true, budgetMs = 15_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (until()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * A capture file that PARSES, which is the only condition worth waiting for.
 * `existsSync` goes true the instant the file is created and before the write
 * lands, so polling on it reads an empty file and fails with "Unexpected end of
 * JSON input" -- rarely on an idle box and reliably on a busy one.
 */
function parses(file: string): boolean {
  try {
    JSON.parse(fs.readFileSync(file, "utf-8"));
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lane13-capture-"));
  workspace = path.join(stateDir, "workspaces", AGENT);
  fs.mkdirSync(workspace, { recursive: true });
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  // A real registration, so the real workspace resolver answers -- the capture
  // paths are resolved through the same authority the rest of the plugin uses,
  // and a test that stubbed it would not notice if that stopped being true.
  fs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH,
    `${JSON.stringify({ agents: { list: [{ id: AGENT, name: "Ada", workspace }] } }, null, 2)}\n`,
    "utf-8",
  );
  captureDir = promptCaptureDir(AGENT);
  fs.mkdirSync(captureDir, { recursive: true });
  setSwitch(true);
  getLlmInputCache().clear();
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  getLlmInputCache().clear();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("summariseTool", () => {
  it("keeps only name, description and schema", () => {
    // Pi tools are class instances with closures and runtime state hanging off
    // them; the capture file has to stay small and serialisable.
    const runtime = { run: () => {}, session: { big: "x".repeat(1000) } };
    expect(
      summariseTool({ name: "read", description: "read a file", parameters: { a: 1 }, ...runtime }),
    ).toEqual({ name: "read", description: "read a file", schema: { a: 1 } });
  });

  it("takes the schema from the first field that has one", () => {
    const order = ["parameters", "inputSchema", "input_schema", "schema"];
    for (let i = 0; i < order.length; i += 1) {
      const raw: Record<string, unknown> = { name: "t" };
      // Fill this field and every LATER one; the earlier field must win.
      for (const field of order.slice(i)) raw[field] = field;
      expect(summariseTool(raw)?.schema).toBe(order[i]);
    }
    expect(summariseTool({ name: "t" })?.schema).toBeNull();
  });

  it("returns null for anything without a usable name", () => {
    for (const raw of [null, undefined, "read", 7, {}, { name: "" }, { name: 3 }]) {
      expect(summariseTool(raw)).toBeNull();
    }
  });

  it("defaults a missing or non-string description to the empty string", () => {
    expect(summariseTool({ name: "t" })?.description).toBe("");
    expect(summariseTool({ name: "t", description: 5 })?.description).toBe("");
  });
});

describe("summariseTools", () => {
  it("returns an empty list for anything that is not an array", () => {
    for (const raw of [null, undefined, {}, "read", 7]) expect(summariseTools(raw)).toEqual([]);
  });

  it("drops the entries it cannot summarise and keeps the rest in order", () => {
    expect(summariseTools([{ name: "a" }, null, { name: "" }, { name: "b" }])).toEqual([
      { name: "a", description: "", schema: null },
      { name: "b", description: "", schema: null },
    ]);
  });
});

describe("captureCacheKey", () => {
  it("joins the agent and session, collapsing every empty session to one key", () => {
    expect(captureCacheKey("ada", "sess-1")).toBe("ada::sess-1");
    // The "" fallback covers pre-sessionKey captures and synthetic hook
    // firings with no session, and they must all land on ONE key rather than
    // one per undefined.
    for (const empty of [undefined, null, ""]) {
      expect(captureCacheKey("ada", empty)).toBe("ada::");
    }
  });
});

describe("the in-memory cache", () => {
  it("is one Map, on the documented globalThis key", () => {
    // The hook path (agent runner) and the RPC path (server context) are
    // separate closures under plugin double-evaluation, so this Map lives on
    // globalThis under a shared key so both evaluations reach the same instance.
    expect(getLlmInputCache()).toBe(getLlmInputCache());
    expect((globalThis as Record<string, unknown>).__llmInputCache).toBe(getLlmInputCache());
  });

  it("holds at most 64 entries, evicting the stalest write first", () => {
    for (let i = 0; i < 70; i += 1) {
      setLlmInputCapture(captureCacheKey("ada", `s${i}`), capture());
    }
    const cache = getLlmInputCache();
    expect(cache.size).toBe(64);
    expect(cache.has("ada::s5")).toBe(false);
    expect(cache.has("ada::s6")).toBe(true);
    expect(cache.has("ada::s69")).toBe(true);
  });

  it("re-writing a key makes it the freshest, not the stalest", () => {
    // Insertion order IS recency order here, which only holds because the
    // setter deletes before it sets. Without that, the busiest session would be
    // the first one evicted.
    for (let i = 0; i < 64; i += 1) setLlmInputCapture(captureCacheKey("ada", `s${i}`), capture());
    setLlmInputCapture(captureCacheKey("ada", "s0"), capture({ userPrompt: "again" }));
    setLlmInputCapture(captureCacheKey("ada", "new"), capture());

    const cache = getLlmInputCache();
    expect(cache.size).toBe(64);
    expect(cache.has("ada::s0")).toBe(true);
    expect(cache.get("ada::s0")?.userPrompt).toBe("again");
    expect(cache.has("ada::s1")).toBe(false);
  });

  it("never changes the system prompt it stores, pooled or not", () => {
    // The interning pool replaces an equal system prompt with the pooled copy
    // so 64 entries share one ~200KB string. Equal strings are
    // indistinguishable in JS, so what is asserted is the invariant a refactor
    // could break: the value that goes in is the value that comes out, for the
    // same agent and for a different one.
    const prompt = `you are ${"x".repeat(500)}`;
    setLlmInputCapture("ada::one", capture({ systemPrompt: prompt }));
    setLlmInputCapture("ada::two", capture({ systemPrompt: `${"you are "}${"x".repeat(500)}` }));
    setLlmInputCapture("ada::three", capture({ systemPrompt: "different prompt" }));
    setLlmInputCapture("bob::one", capture({ systemPrompt: "bob's own prompt" }));

    const cache = getLlmInputCache();
    expect(cache.get("ada::one")?.systemPrompt).toBe(prompt);
    expect(cache.get("ada::two")?.systemPrompt).toBe(prompt);
    expect(cache.get("ada::three")?.systemPrompt).toBe("different prompt");
    expect(cache.get("bob::one")?.systemPrompt).toBe("bob's own prompt");
  });
});

describe("saveCapturedToDisk", () => {
  it("writes the agent-level latest file", async () => {
    const agentLevel = latestFilePath();
    saveCapturedToDisk(AGENT, capture(), { warn: vi.fn() });
    await settled(() => parses(agentLevel));
    const written = JSON.parse(fs.readFileSync(agentLevel, "utf-8"));
    expect(written.systemPrompt).toBe("you are a helpful agent");
    expect(written.capturedAt).toBe(1_700_000_000_000);
  });

  it("also writes the per-session file, at the hashed path", async () => {
    const sessionPath = sessionFilePath("sess-1");
    saveCapturedToDisk(AGENT, capture({ sessionKey: "sess-1" }), { warn: vi.fn() });
    await settled(() => parses(sessionPath));
    expect(fs.existsSync(sessionPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(sessionPath, "utf-8")).sessionKey).toBe("sess-1");
  });

  it("writes only the agent-level file when there is no session", async () => {
    const agentLevel = latestFilePath();
    saveCapturedToDisk(AGENT, capture({ sessionKey: null }), { warn: vi.fn() });
    await settled(() => parses(agentLevel));
    expect(fs.existsSync(agentLevel)).toBe(true);
    // The directory holds the latest file and nothing else: no session file.
    expect(fs.readdirSync(captureDir)).toEqual([PROMPT_CAPTURE_LATEST_FILENAME]);
  });

  it("a later session does not take the earlier session's own file with it", async () => {
    // The whole point of the per-session file: the agent-level one is
    // "whichever session fired most recently", and reading it as "the agent's
    // base prompt" is the mistake this split exists to prevent.
    saveCapturedToDisk(AGENT, capture({ sessionKey: "first", userPrompt: "one" }), { warn: vi.fn() });
    await settled(() => parses(sessionFilePath("first")));
    saveCapturedToDisk(AGENT, capture({ sessionKey: "second", userPrompt: "two" }), { warn: vi.fn() });
    await settled(() => parses(sessionFilePath("second")) && parses(latestFilePath()));

    expect(JSON.parse(fs.readFileSync(sessionFilePath("first"), "utf-8")).userPrompt).toBe("one");
    expect(JSON.parse(fs.readFileSync(sessionFilePath("second"), "utf-8")).userPrompt).toBe("two");
    expect(
      JSON.parse(fs.readFileSync(latestFilePath(), "utf-8")).userPrompt,
    ).toBe("two");
  });

  it("warns rather than throwing when the capture directory cannot be written", async () => {
    // Fire-and-forget: a capture failure must never take the LLM call with it.
    fs.rmSync(captureDir, { recursive: true, force: true });
    fs.writeFileSync(captureDir, "not a directory", "utf-8");
    const warn = vi.fn();
    expect(() => saveCapturedToDisk(AGENT, capture({ sessionKey: "s" }), { warn })).not.toThrow();
    await settled(() => warn.mock.calls.length > 0);
    expect(warn).toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(" ")).toContain("prompt-capture");
  });

  it("serialises back-to-back writes so an older capture never overwrites a newer one", async () => {
    const sessionKey = "sess-order";
    const sessionPath = sessionFilePath(sessionKey);
    const agentLevel = latestFilePath();
    // Large first payload vs tiny second payload: unserialised writes let the
    // small newer write finish first and then get clobbered by the large older
    // write (`llm_input` overwriting `llm_output`).
    const warn = vi.fn();
    for (let round = 0; round < 5; round += 1) {
      saveCapturedToDisk(
        AGENT,
        capture({
          sessionKey,
          systemPrompt: `old-${round}-${"x".repeat(256 * 1024)}`,
          userPrompt: `older-${round}`,
          inputTokens: null,
        }),
        { warn },
      );
      saveCapturedToDisk(
        AGENT,
        capture({
          sessionKey,
          systemPrompt: `new-${round}`,
          userPrompt: `newer-${round}`,
          inputTokens: 100 + round,
        }),
        { warn },
      );
    }

    await settled(() => {
      try {
        const latest = JSON.parse(fs.readFileSync(agentLevel, "utf-8"));
        const session = JSON.parse(fs.readFileSync(sessionPath, "utf-8"));
        return latest.inputTokens === 104 && session.inputTokens === 104;
      } catch {
        return false;
      }
    });
    // Give any lagging out-of-order write a chance to clobber the final files.
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(JSON.parse(fs.readFileSync(agentLevel, "utf-8"))).toMatchObject({
      userPrompt: "newer-4",
      inputTokens: 104,
    });
    expect(JSON.parse(fs.readFileSync(sessionPath, "utf-8"))).toMatchObject({
      userPrompt: "newer-4",
      inputTokens: 104,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("replaces capture files atomically so concurrent reads never observe a truncated file", async () => {
    const sessionKey = "sess-atomic";
    const warn = vi.fn();
    saveCapturedToDisk(AGENT, capture({ sessionKey, inputTokens: 1 }), { warn });
    await settled(() => parses(sessionFilePath(sessionKey)));

    const totalWrites = 25;
    for (let count = 2; count <= totalWrites; count += 1) {
      saveCapturedToDisk(
        AGENT,
        capture({
          sessionKey,
          systemPrompt: `prompt-${count}-${"a".repeat(32 * 1024)}`,
          inputTokens: count,
        }),
        { warn },
      );
    }

    let highestSeen = 0;
    let reads = 0;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const loaded = await loadCaptureFromDisk(AGENT, sessionKey);
      reads += 1;
      expect(loaded).not.toBeNull();
      const inputCount = loaded?.inputTokens ?? 0;
      expect(inputCount).toBeGreaterThanOrEqual(highestSeen);
      highestSeen = inputCount;
      if (inputCount === totalWrites) {
        break;
      }
    }
    expect(reads).toBeGreaterThan(0);
    expect(highestSeen).toBe(totalWrites);
    expect(warn).not.toHaveBeenCalled();
  });

  it("snapshots its target directory synchronously so a later state-dir change cannot redirect it", async () => {
    const sessionKey = "sess-snapshot";
    const secondStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "chunk13-capture-second-"));
    try {
      const firstDir = captureDir;
      const firstSessionPath = sessionFilePath(sessionKey);
      const warn = vi.fn();

      // Remove captureDir so mkdir has to await, then immediately switch
      // PLAYER_ONE_STATE_DIR before the async write resumes.
      fs.rmSync(firstDir, { recursive: true, force: true });
      saveCapturedToDisk(AGENT, capture({ sessionKey, userPrompt: "belongs-to-first" }), { warn });

      process.env.PLAYER_ONE_STATE_DIR = secondStateDir;
      const secondDir = promptCaptureDir(AGENT);
      fs.mkdirSync(secondDir, { recursive: true });

      await settled(() => parses(firstSessionPath));
      // Allow any misdirected write to land in secondDir before asserting.
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(JSON.parse(fs.readFileSync(firstSessionPath, "utf-8")).userPrompt).toBe("belongs-to-first");
      expect(fs.readdirSync(secondDir)).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      process.env.PLAYER_ONE_STATE_DIR = stateDir;
      fs.rmSync(secondStateDir, { recursive: true, force: true });
    }
  });
});

describe("loadCaptureFromDisk", () => {
  it("reads the agent-level file and fills the optional fields", async () => {
    fs.writeFileSync(
      latestFilePath(),
      JSON.stringify({ systemPrompt: "sp", capturedAt: 42 }),
      "utf-8",
    );
    expect(await loadCaptureFromDisk(AGENT)).toEqual({
      systemPrompt: "sp",
      userPrompt: "",
      historyCount: 0,
      provider: "",
      model: "",
      imagesCount: 0,
      tools: [],
      capturedAt: 42,
      sessionKey: null,
      inputTokens: null,
      outputTokens: null,
    });
  });

  it("reads the per-session file when a session is named", async () => {
    fs.writeFileSync(
      sessionFilePath("sess-1"),
      JSON.stringify(capture({ sessionKey: "sess-1", userPrompt: "session one" })),
      "utf-8",
    );
    fs.writeFileSync(
      latestFilePath(),
      JSON.stringify(capture({ userPrompt: "agent level" })),
      "utf-8",
    );
    expect((await loadCaptureFromDisk(AGENT, "sess-1"))?.userPrompt).toBe("session one");
    expect((await loadCaptureFromDisk(AGENT))?.userPrompt).toBe("agent level");
  });

  it("primes the cache, so an evicted entry comes back from disk", async () => {
    // The eviction above is only safe because of this: disk is the store.
    fs.writeFileSync(
      latestFilePath(),
      JSON.stringify(capture({ sessionKey: "sess-1" })),
      "utf-8",
    );
    getLlmInputCache().clear();
    await loadCaptureFromDisk(AGENT);
    expect(getLlmInputCache().get(captureCacheKey(AGENT, "sess-1"))?.systemPrompt).toBe(
      "you are a helpful agent",
    );
  });

  it("returns null for a missing, unparseable or incomplete capture", async () => {
    expect(await loadCaptureFromDisk(AGENT)).toBeNull();

    const file = latestFilePath();
    fs.writeFileSync(file, "{not json", "utf-8");
    expect(await loadCaptureFromDisk(AGENT)).toBeNull();

    // `systemPrompt` and `capturedAt` are the two fields every consumer reads
    // without checking, so a file missing either is treated as absent.
    fs.writeFileSync(file, JSON.stringify({ capturedAt: 1 }), "utf-8");
    expect(await loadCaptureFromDisk(AGENT)).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ systemPrompt: "sp" }), "utf-8");
    expect(await loadCaptureFromDisk(AGENT)).toBeNull();
  });

  it("CONTROL: the same fixture IS readable, so the null cases mean something", async () => {
    fs.writeFileSync(
      latestFilePath(),
      JSON.stringify(capture()),
      "utf-8",
    );
    expect((await loadCaptureFromDisk(AGENT))?.systemPrompt).toBe("you are a helpful agent");
  });
});

describe("the diagnostics.promptCapture switch", () => {
  it("is what isPromptCaptureEnabled reports, and OFF is the answer with no config at all", () => {
    setSwitch(false);
    expect(isPromptCaptureEnabled()).toBe(false);
    setSwitch(true);
    expect(isPromptCaptureEnabled()).toBe(true);
  });

  it("off, writes nothing at all -- and the same call with it ON does write", async () => {
    setSwitch(false);
    saveCapturedToDisk(AGENT, capture({ sessionKey: "sess-1" }), { warn: vi.fn() });
    await settled(() => false, 300); // give the fire-and-forget write every chance
    expect(fs.readdirSync(captureDir)).toEqual([]);

    // CONTROL: the same fixture, the same call, switch on. Without this the
    // assertion above would pass just as well against a broken path.
    setSwitch(true);
    saveCapturedToDisk(AGENT, capture({ sessionKey: "sess-1" }), { warn: vi.fn() });
    await settled(() => parses(sessionFilePath("sess-1")));
    expect(fs.readdirSync(captureDir).sort()).toEqual(
      [PROMPT_CAPTURE_LATEST_FILENAME, path.basename(sessionFilePath("sess-1"))].sort(),
    );
  });

  it("off, caches nothing -- the heap must not fill either", () => {
    setSwitch(false);
    setLlmInputCapture(captureCacheKey(AGENT, "sess-1"), capture());
    expect(getLlmInputCache().size).toBe(0);

    setSwitch(true);
    setLlmInputCapture(captureCacheKey(AGENT, "sess-1"), capture());
    expect(getLlmInputCache().size).toBe(1);
  });

  it("off, reads nothing back even when a capture file is sitting there", async () => {
    fs.writeFileSync(latestFilePath(), JSON.stringify(capture()), "utf-8");
    setSwitch(false);
    expect(await loadCaptureFromDisk(AGENT)).toBeNull();
    setSwitch(true);
    expect((await loadCaptureFromDisk(AGENT))?.systemPrompt).toBe("you are a helpful agent");
  });

  it("never writes into the agent's workspace, on or off", async () => {
    // The old location (`<workspace>/captures/`, `<workspace>/.prompt-capture.json`)
    // is what Fold indexed and cloud sync uploaded. Nothing may go back there.
    setSwitch(true);
    saveCapturedToDisk(AGENT, capture({ sessionKey: "sess-1" }), { warn: vi.fn() });
    await settled(() => parses(sessionFilePath("sess-1")));
    expect(fs.readdirSync(workspace)).toEqual([]);
  });
});
