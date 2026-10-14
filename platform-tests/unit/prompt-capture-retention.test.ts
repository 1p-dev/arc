import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CAPTURES_KEEP,
  CAPTURES_MAX_AGE_MS,
  PROMPT_CAPTURE_LATEST_FILENAME,
  getLlmInputCache,
  promptCaptureDir,
  pruneSessionCaptures,
  saveCapturedToDisk,
  type CapturedLlmInput,
} from "../../runtime/src/agents/prompt-config/capture.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../runtime/src/config/io.js";

/**
 * Retention for the agent's capture directory (#730).
 *
 * One capture per session was written and nothing ever deleted one: a
 * production tenant carried 8,111 files (143 MB) in a single agent workspace,
 * and four workspace-root Fold projects were indexing 589 of them (94 MB) as
 * if they were memories. The cap here is the one `model-copy/` has had all
 * along (`pruneModelCopyCaptures`), applied to the directory that actually
 * grows without limit.
 *
 * Three properties carry the fix, and each is a way it could go wrong:
 *   - the newest N survive and the rest do not, ordered by mtime;
 *   - an age bound removes stale captures even inside the count cap, because
 *     the Observe views only ever want recent sessions;
 *   - the capture just written is NEVER the one pruned. It is the newest file
 *     in the directory by construction, but only until two sessions share an
 *     mtime millisecond, so the write protects its own file by name rather
 *     than by trusting the sort.
 *
 * The agent-level "latest" file shares the directory with the session captures
 * since the 2026-09-14 move out of the workspace, and is asserted untouched: a
 * prune that matched on ".json" rather than on the hashed name this module
 * writes would take the file every RPC consumer still depends on. Only
 * `<32 hex>.json` is ours to delete.
 */

const AGENT = "ada";
let stateDir: string;
let workspace: string;
let capturesDir: string;
const savedEnv = new Map<string, string | undefined>();

function capture(overrides: Partial<CapturedLlmInput> = {}): CapturedLlmInput {
  return {
    systemPrompt: "you are a helpful agent",
    userPrompt: "hello",
    historyCount: 3,
    provider: "anthropic",
    model: "claude-opus-4-8",
    imagesCount: 0,
    tools: [],
    capturedAt: 1_700_000_000_000,
    sessionKey: null,
    inputTokens: null,
    outputTokens: null,
    ...overrides,
  };
}

function hashed(sessionKey: string): string {
  return crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 32);
}

function sessionFilePath(sessionKey: string): string {
  return path.join(capturesDir, `${hashed(sessionKey)}.json`);
}

/** A capture file with a chosen age, named the way the writer names them. */
function seedCapture(name: string, ageMs: number): string {
  fs.mkdirSync(capturesDir, { recursive: true });
  const file = path.join(capturesDir, name);
  fs.writeFileSync(file, `${JSON.stringify(capture())}\n`, "utf-8");
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(file, at, at);
  return file;
}

function seedSessionCapture(index: number, ageMs: number): string {
  return seedCapture(`${hashed(`sess-${index}`)}.json`, ageMs);
}

function names(): string[] {
  return fs.readdirSync(capturesDir).sort();
}

/** Only the files retention owns: `<32 hex>.json`, never the latest copy. */
function sessionNames(): string[] {
  return names().filter((name) => /^[0-9a-f]{32}\.json$/.test(name));
}

/** `saveCapturedToDisk` is fire-and-forget real I/O; poll for the condition. */
async function settled(until: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (until()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "fix730-captures-"));
  workspace = path.join(stateDir, "workspaces", AGENT);
  fs.mkdirSync(workspace, { recursive: true });
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  // A real registration: the capture paths resolve through the same workspace
  // authority the runtime uses, so a stub could not hide a resolver change.
  fs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH,
    `${JSON.stringify({ agents: { list: [{ id: AGENT, name: "Ada", workspace }] } }, null, 2)}\n`,
    "utf-8",
  );
  capturesDir = promptCaptureDir(AGENT);
  fs.mkdirSync(capturesDir, { recursive: true });
  // Retention only ever runs behind a write, and a write only happens with the
  // switch on (`diagnostics.promptCapture`, off by default since 2026-09-14).
  setRuntimeConfigSnapshot({ diagnostics: { promptCapture: true } } as never);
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

describe("pruneSessionCaptures", () => {
  it("keeps the newest N by mtime and removes the rest", async () => {
    for (let i = 0; i < 8; i += 1) {
      seedSessionCapture(i, i * 60_000);
    }
    const removed = await pruneSessionCaptures(capturesDir, { keep: 3, maxAgeMs: 0 });

    expect(removed).toHaveLength(5);
    expect(names()).toEqual([hashed("sess-0"), hashed("sess-1"), hashed("sess-2")].map((h) => `${h}.json`).sort());
  });

  it("removes captures past the age bound even when the count cap would keep them", async () => {
    const fresh = seedSessionCapture(0, 60_000);
    seedSessionCapture(1, 40 * 24 * 60 * 60 * 1000);

    await pruneSessionCaptures(capturesDir, { keep: 50, maxAgeMs: 30 * 24 * 60 * 60 * 1000 });

    expect(names()).toEqual([path.basename(fresh)]);
  });

  it("never removes the capture just written, whatever its age says", async () => {
    // A capture is rewritten in place when `llm_output` fills in the token
    // counts, and a clock skew or a copied workspace can hand it an mtime
    // older than the bound. Deleting the file this very write produced would
    // make a session's own prompt unreadable in Observe the moment it ran.
    const own = seedSessionCapture(0, 400 * 24 * 60 * 60 * 1000);
    seedSessionCapture(1, 1000);

    const removed = await pruneSessionCaptures(capturesDir, {
      keep: 1,
      maxAgeMs: 24 * 60 * 60 * 1000,
      keepFile: own,
    });

    expect(removed).not.toContain(path.basename(own));
    expect(fs.existsSync(own)).toBe(true);
  });

  it("leaves files it does not own alone", async () => {
    seedCapture("notes.md", 0);
    seedCapture("not-a-capture.json", 0);
    seedSessionCapture(0, 10 * 365 * 24 * 60 * 60 * 1000);

    await pruneSessionCaptures(capturesDir, { keep: 0, maxAgeMs: 1000 });

    expect(names()).toEqual(["not-a-capture.json", "notes.md"]);
  });

  it("is a no-op on a missing directory", async () => {
    await expect(pruneSessionCaptures(path.join(stateDir, "nope"), { keep: 1 })).resolves.toEqual([]);
  });
});

describe("saveCapturedToDisk retention", () => {
  it("prunes the directory down to the cap on write", async () => {
    for (let i = 0; i < CAPTURES_KEEP + 5; i += 1) {
      seedSessionCapture(i, (i + 1) * 60_000);
    }
    const own = sessionFilePath("fresh");

    saveCapturedToDisk(AGENT, capture({ sessionKey: "fresh" }), { warn: vi.fn() });
    await settled(() => fs.existsSync(own) && sessionNames().length <= CAPTURES_KEEP);

    const after = sessionNames();
    expect(after).toHaveLength(CAPTURES_KEEP);
    expect(after).toContain(path.basename(own));
    // The oldest seeded capture is the one that goes.
    expect(after).not.toContain(`${hashed(`sess-${CAPTURES_KEEP + 4}`)}.json`);
  });

  it("leaves the agent-level latest file alone", async () => {
    const agentLevel = path.join(capturesDir, PROMPT_CAPTURE_LATEST_FILENAME);
    for (let i = 0; i < CAPTURES_KEEP + 3; i += 1) {
      seedSessionCapture(i, (i + 1) * 60_000);
    }

    saveCapturedToDisk(AGENT, capture({ sessionKey: "fresh", userPrompt: "latest" }), { warn: vi.fn() });
    await settled(() => fs.existsSync(agentLevel) && sessionNames().length <= CAPTURES_KEEP);

    expect(fs.existsSync(agentLevel)).toBe(true);
    expect(JSON.parse(fs.readFileSync(agentLevel, "utf-8")).userPrompt).toBe("latest");
  });

  it("holds a bound small enough that the Observe views stay cheap", () => {
    // Not a style assertion: the whole defect was an unbounded directory, and
    // a cap raised to "a few thousand" would reinstate it quietly.
    expect(CAPTURES_KEEP).toBeLessThanOrEqual(50);
    expect(CAPTURES_KEEP).toBeGreaterThan(0);
    expect(CAPTURES_MAX_AGE_MS).toBeGreaterThan(0);
  });
});
