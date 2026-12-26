/**
 * Chunk 14 pin: the nine `debug.*` runtime methods at their RPC boundary.
 *
 * Only their SCOPES were pinned (platform-rpc-scopes.test.ts); no handler had
 * coverage. They are an operator-facing diagnostic surface that reads
 * transcripts, writes heap snapshots and mutates process-wide inspector state,
 * so the shapes and the guards are worth writing down before the module moves.
 *
 * The doubles deliberately name the REAL modules rather than the plugin-sdk
 * seams the file imported through before the move. That is why nothing here
 * needed repointing when it became a core handler map: the seams re-export
 * with live bindings, so the same doubles bite on both sides.
 */
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const files = vi.hoisted(() => ({
  listSessionKeys: vi.fn(),
  loadSessionMeta: vi.fn(),
  resolveSessionFile: vi.fn(),
  findDeletedTranscriptById: vi.fn(),
  parseAgentIdFromKey: vi.fn(),
}));
const transcripts = vi.hoisted(() => ({
  readTranscript: vi.fn(),
  readSystemPrompt: vi.fn(),
  estimateTokens: vi.fn(),
  analyseTranscriptTokens: vi.fn(),
  mapTranscriptEntryForDebug: vi.fn(),
}));
const index = vi.hoisted(() => ({ sessionIndexUsageWindows: vi.fn() }));
const forge = vi.hoisted(() => ({ searchForgeTemplates: vi.fn() }));

vi.mock("../../runtime/src/sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...files,
}));
vi.mock("../../runtime/src/sessions/transcript-read.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...transcripts,
}));
vi.mock("../../runtime/src/chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...index,
}));
vi.mock("../../runtime/src/agents/forge/template-search.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...forge,
}));

import { debugHandlers } from "../../runtime/src/gateway/server-methods/debug.js";
import { filterTranscriptMessageForNonOwner } from "../../runtime/src/sessions/owner-failure-redaction.js";

type Handler = (req: unknown) => Promise<void>;
let methods: Map<string, Handler>;
let logged: string[];

function install() {
  methods = new Map();
  logged = [];
  // The plugin registered these through api.registerGatewayMethod; they are a
  // core handler map now, so the install keeps the registration shape.
  for (const [name, handler] of Object.entries(debugHandlers)) {
    methods.set(name, handler as Handler);
  }
}

async function call(method: string, params?: Record<string, unknown>, client?: unknown) {
  let out: { ok: boolean; payload: any } | undefined;
  await methods.get(method)!({
    params,
    ...(client !== undefined ? { client } : {}),
    respond: (ok: boolean, payload: unknown) => {
      out = { ok, payload };
    },
    // `api.logger` on the plugin side; the runtime hands the plugin registry
    // this exact logger, so the sink is unchanged.
    context: {
      logGateway: {
        info: (m: string) => logged.push(m),
        // A failure logs at warn, and the sanitised refusal is only honest if
        // the detail it withholds still reaches the log.
        warn: (m: string) => logged.push(m),
      },
    },
  } as never);
  if (!out) throw new Error(`${method} did not respond`);
  return out;
}

beforeEach(() => {
  for (const m of [
    ...Object.values(files),
    ...Object.values(transcripts),
    index.sessionIndexUsageWindows,
    forge.searchForgeTemplates,
  ])
    m.mockReset();
  // Clear the MAP, not the globalThis key. The module does
  //   const tokenUsageCache = (_gv.__g1_tokenUsageCache as Map) ?? new Map();
  // at import, so it holds its own reference: deleting the property leaves the
  // module using the same populated Map and cases leak into each other. Two
  // cases below failed for exactly that reason before this line was right.
  ((globalThis as Record<string, unknown>).__g1_tokenUsageCache as Map<string, unknown> | undefined)?.clear();
  delete (globalThis as Record<string, unknown>).__cpuProfileSession;
  delete (globalThis as Record<string, unknown>).__cpuProfileStartedAt;
  install();
});

afterEach(() => vi.restoreAllMocks());

describe("the debug method set", () => {
  it("registers exactly these nine", () => {
    expect([...methods.keys()].sort()).toEqual([
      "debug.eventloop",
      "debug.forge_search",
      "debug.heapsnapshot",
      "debug.meminfo",
      "debug.profile.start",
      "debug.profile.stop",
      "debug.session.list",
      "debug.session.read",
      "debug.session.tokenUsage",
    ]);
  });
});

describe("debug.eventloop", () => {
  it("reports a measured lag alongside process vitals", async () => {
    const r = await call("debug.eventloop");
    expect(r.ok).toBe(true);
    expect(r.payload).toMatchObject({
      lagMs: expect.any(Number),
      respondMs: expect.any(Number),
      uptime: expect.any(Number),
      memoryMB: expect.any(Number),
    });
  });
});

describe("debug.forge_search", () => {
  it("defaults the query and the limit, and projects only four fields", async () => {
    forge.searchForgeTemplates.mockResolvedValue([
      { template: { id: "t1", title: "T", name: "n", secret: "x" }, score: 0.9 },
    ]);
    const r = await call("debug.forge_search");
    expect(forge.searchForgeTemplates).toHaveBeenCalledWith("website builder", 8);
    expect(r.payload).toEqual({
      query: "website builder",
      count: 1,
      // The raw template is NOT echoed; only these four fields.
      results: [{ id: "t1", title: "T", name: "n", score: 0.9 }],
    });
  });

  it("passes an explicit query and limit through", async () => {
    forge.searchForgeTemplates.mockResolvedValue([]);
    await call("debug.forge_search", { query: "shop", limit: 2 });
    expect(forge.searchForgeTemplates).toHaveBeenCalledWith("shop", 2);
  });

  it("reports a search failure with its message and stack", async () => {
    forge.searchForgeTemplates.mockRejectedValue(new Error("index missing"));
    const r = await call("debug.forge_search");
    expect(r.ok).toBe(false);
    expect(r.payload.message).toBe("index missing");
    expect(r.payload.stack).toBeTypeOf("string");
  });
});

describe("debug.session.list", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    sessionKey: "agent:main:web:a",
    sessionId: "sid-a",
    agentId: "main",
    label: "Label",
    model: "claude-opus-4-8",
    modelProvider: "anthropic",
    inputTokens: 10,
    outputTokens: 20,
    totalTokens: 30,
    contextTokens: 40,
    spawnedBy: "agent:main:main",
    spawnDepth: 1,
    loadedTools: ["read"],
    loadedSkills: ["s"],
    updatedAt: 1_787_000_000_000,
    ...over,
  });

  it("projects each row and renders updatedAt as ISO", async () => {
    files.listSessionKeys.mockResolvedValue([row()]);
    const r = await call("debug.session.list");
    expect(r.payload.sessions[0]).toEqual({
      sessionKey: "agent:main:web:a",
      sessionId: "sid-a",
      agentId: "main",
      label: "Label",
      model: "claude-opus-4-8",
      provider: "anthropic",
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
      contextTokens: 40,
      spawnedBy: "agent:main:main",
      spawnDepth: 1,
      loadedTools: ["read"],
      loadedSkills: ["s"],
      updatedAt: new Date(1_787_000_000_000).toISOString(),
    });
  });

  it("falls back to displayName when there is no label", async () => {
    files.listSessionKeys.mockResolvedValue([row({ label: undefined, displayName: "Shown" })]);
    const r = await call("debug.session.list");
    expect(r.payload.sessions[0]!.label).toBe("Shown");
  });

  it("pages with a default limit of fifty and reports the full total", async () => {
    files.listSessionKeys.mockResolvedValue(Array.from({ length: 60 }, () => row()));
    const first = await call("debug.session.list");
    expect(first.payload).toMatchObject({ total: 60, showing: 50, offset: 0 });
    const second = await call("debug.session.list", { limit: 20, offset: 50 });
    expect(second.payload).toMatchObject({ total: 60, showing: 10, offset: 50 });
  });

  it("turns hoursAgo into a minUpdatedAt floor for the store query", async () => {
    files.listSessionKeys.mockResolvedValue([]);
    const before = Date.now();
    await call("debug.session.list", { agentId: "main", label: "x", hoursAgo: 2 });
    const arg = files.listSessionKeys.mock.calls[0]![0] as { minUpdatedAt: number };
    expect(arg).toMatchObject({ agentId: "main", labelContains: "x" });
    expect(arg.minUpdatedAt).toBeGreaterThanOrEqual(before - 2 * 3600_000 - 5_000);
  });

  it("omits the floor entirely when hoursAgo is absent", async () => {
    files.listSessionKeys.mockResolvedValue([]);
    await call("debug.session.list");
    expect(files.listSessionKeys.mock.calls[0]![0]).toMatchObject({ minUpdatedAt: undefined });
  });
});

describe("debug.session.tokenUsage", () => {
  it("defaults to the 1h/24h/7d windows", async () => {
    index.sessionIndexUsageWindows.mockReturnValue([{ hours: 1 }]);
    await call("debug.session.tokenUsage");
    expect(index.sessionIndexUsageWindows).toHaveBeenCalledWith([1, 24, 168], undefined);
  });

  it("lowercases and trims the provider filter", async () => {
    index.sessionIndexUsageWindows.mockReturnValue([]);
    await call("debug.session.tokenUsage", { providerContains: "  OLLAMA " });
    expect(index.sessionIndexUsageWindows).toHaveBeenCalledWith([1, 24, 168], "ollama");
  });

  it("serves a repeat inside the TTL from cache -- the whole point of it", async () => {
    // The UI polls per provider on every visible tab every 30s; the cache
    // collapses concurrent polls into one SQL query.
    index.sessionIndexUsageWindows.mockReturnValue([{ hours: 1 }]);
    const first = await call("debug.session.tokenUsage", { windowsHours: [1] });
    const second = await call("debug.session.tokenUsage", { windowsHours: [1] });
    expect(index.sessionIndexUsageWindows).toHaveBeenCalledTimes(1);
    expect(second.payload).toEqual(first.payload);
  });

  it("queries again once the TTL has passed", async () => {
    index.sessionIndexUsageWindows.mockReturnValue([{ hours: 1 }]);
    await call("debug.session.tokenUsage", { windowsHours: [1] });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_001);
    await call("debug.session.tokenUsage", { windowsHours: [1] });
    expect(index.sessionIndexUsageWindows).toHaveBeenCalledTimes(2);
  });

  it("keys the cache by provider AND window set, so they do not collide", async () => {
    index.sessionIndexUsageWindows.mockReturnValue([]);
    await call("debug.session.tokenUsage", { windowsHours: [1] });
    await call("debug.session.tokenUsage", { windowsHours: [24] });
    await call("debug.session.tokenUsage", { windowsHours: [1], providerContains: "xai" });
    expect(index.sessionIndexUsageWindows).toHaveBeenCalledTimes(3);
  });

  it("ignores non-positive window values rather than querying for them", async () => {
    index.sessionIndexUsageWindows.mockReturnValue([]);
    await call("debug.session.tokenUsage", { windowsHours: [1, 0, -3, 24] });
    expect(index.sessionIndexUsageWindows).toHaveBeenCalledWith([1, 24], undefined);
  });
});

describe("debug.session.read", () => {
  it("refuses when no transcript can be located, with a stable code", async () => {
    files.loadSessionMeta.mockResolvedValue(null);
    files.parseAgentIdFromKey.mockReturnValue(undefined);
    const r = await call("debug.session.read", { sessionKey: "agent:main:web:gone" });
    expect(r).toEqual({
      ok: false,
      payload: { error: "session_not_found", message: "Could not locate transcript." },
    });
  });

  // The census: this handler deletes `__agentDir` from its SUCCESS payload so a
  // caller never learns where an agent's files live, and then rendered
  // `err?.message` on failure, which for a failed read is
  // `ENOENT: no such file or directory, open '<abs path>'`. It publishes
  // `transcriptFile` deliberately; the agent directory it hides is exactly what
  // a raw fs message hands back. The detail goes to the runtime log instead.
  it("answers a sentence when the read throws, not the path it failed on", async () => {
    files.loadSessionMeta.mockResolvedValue({ sessionId: "sid" });
    files.resolveSessionFile.mockResolvedValue("/t/sid.jsonl");
    transcripts.readTranscript.mockRejectedValue(
      new Error("ENOENT: no such file or directory, open '/data/state/agents/main/sid.jsonl'"),
    );

    const r = await call("debug.session.read", { sessionKey: "agent:main:web:a" });

    expect(r.ok).toBe(false);
    expect(r.payload).toEqual({ message: "Failed to read session." });
    const rendered = JSON.stringify(r.payload);
    expect(rendered).not.toContain("/data/state");
    expect(rendered).not.toMatch(/ENOENT/);
    // Withheld from the caller, not lost: the operator can still get the path
    // out of the runtime log.
    expect(logged.join("\n")).toContain("/data/state/agents/main/sid.jsonl");
  });

  // T-1208: the method is READ scope, so a caller's path must never be opened.
  describe("transcriptFile is refused", () => {
    let dir: string;
    beforeEach(() => {
      dir = fsSync.mkdtempSync(nodePath.join(os.tmpdir(), "dbg-read-"));
    });
    afterEach(() => fsSync.rmSync(dir, { recursive: true, force: true }));

    it.each([
      ["an absolute path", (d: string) => nodePath.join(d, "other.jsonl")],
      ["a dot-dot path", (d: string) => `${d}/store/../other.jsonl`],
      ["a symlink pointing out", (d: string) => nodePath.join(d, "store", "link.jsonl")],
      ["a path that is not there", () => "/no/such.jsonl"],
      ["an empty string", () => ""],
    ])("%s", async (_name, make) => {
      fsSync.mkdirSync(nodePath.join(dir, "store"));
      fsSync.writeFileSync(nodePath.join(dir, "other.jsonl"), '{"type":"message"}\n');
      fsSync.symlinkSync(nodePath.join(dir, "other.jsonl"), nodePath.join(dir, "store", "link.jsonl"));
      const r = await call("debug.session.read", { transcriptFile: make(dir) });
      expect(r.ok).toBe(false);
      expect(r.payload.error).toBe("transcript_file_not_accepted");
      expect(transcripts.readTranscript).not.toHaveBeenCalled();
    });

    it("refuses it even beside a sessionKey that resolves", async () => {
      files.loadSessionMeta.mockResolvedValue({ sessionId: "sid" });
      files.resolveSessionFile.mockResolvedValue("/t/sid.jsonl");
      const r = await call("debug.session.read", { sessionKey: "agent:main:web:a", transcriptFile: "/etc/x.jsonl" });
      expect(r.ok).toBe(false);
      expect(transcripts.readTranscript).not.toHaveBeenCalled();
    });

    it("does not look for a deleted transcript under an agent folder that leaves the agents folder", async () => {
      files.loadSessionMeta.mockResolvedValue(null);
      files.parseAgentIdFromKey.mockReturnValue("../../etc");
      const r = await call("debug.session.read", { sessionKey: "agent:../../etc:x", sessionId: "sid" });
      expect(r.ok).toBe(false);
      expect(files.findDeletedTranscriptById).not.toHaveBeenCalled();
      expect(transcripts.readTranscript).not.toHaveBeenCalled();
    });
  });

  it("reads through the store meta and reports the file it used", async () => {
    files.loadSessionMeta.mockResolvedValue({ sessionId: "sid", model: "m", modelProvider: "p" });
    files.resolveSessionFile.mockResolvedValue("/t/sid.jsonl");
    transcripts.readTranscript.mockResolvedValue({ entries: [{ a: 1 }], total: 7, fileBytes: 99 });
    transcripts.mapTranscriptEntryForDebug.mockImplementation((e: unknown, i: number) => ({ i, e }));

    const r = await call("debug.session.read", { sessionKey: "agent:main:web:a" });
    expect(r.ok).toBe(true);
    expect(r.payload).toMatchObject({
      sessionKey: "agent:main:web:a",
      sessionId: "sid",
      transcriptFile: "/t/sid.jsonl",
      transcriptBytes: 99,
      totalMessages: 7,
      showing: 1,
      offset: 0,
      model: "m",
      provider: "p",
    });
    // messagesOnly defaults to true so existing callers are unaffected.
    expect(transcripts.readTranscript).toHaveBeenCalledWith("/t/sid.jsonl", {
      offset: undefined,
      limit: 100,
      roles: undefined,
      messagesOnly: true,
      transformMessage: filterTranscriptMessageForNonOwner,
    });
  });

  it("reads transcripts without the non-owner filter for an owner client", async () => {
    files.loadSessionMeta.mockResolvedValue({ sessionId: "sid", model: "m", modelProvider: "p" });
    files.resolveSessionFile.mockResolvedValue("/t/sid.jsonl");
    transcripts.readTranscript.mockResolvedValue({ entries: [{ a: 1 }], total: 7, fileBytes: 99 });
    transcripts.mapTranscriptEntryForDebug.mockImplementation((e: unknown, i: number) => ({ i, e }));

    const r = await call(
      "debug.session.read",
      { sessionKey: "agent:main:web:a" },
      { connect: { role: "operator", scopes: ["operator.admin"] } },
    );
    expect(r.ok).toBe(true);
    expect(transcripts.readTranscript).toHaveBeenCalledWith("/t/sid.jsonl", {
      offset: undefined,
      limit: 100,
      roles: undefined,
      messagesOnly: true,
    });
  });

  it("adds the system prompt and token breakdown only when asked", async () => {
    files.loadSessionMeta.mockResolvedValue({ sessionId: "sid" });
    files.resolveSessionFile.mockResolvedValue("/t/sid.jsonl");
    transcripts.readTranscript.mockResolvedValue({ entries: [], total: 0, fileBytes: 1 });
    transcripts.readSystemPrompt.mockResolvedValue("PROMPT");
    transcripts.estimateTokens.mockReturnValue(42);
    transcripts.analyseTranscriptTokens.mockResolvedValue({ total: 5 });

    const plain = await call("debug.session.read", { sessionKey: "agent:main:web:a" });
    expect(plain.payload).not.toHaveProperty("systemPrompt");
    expect(plain.payload).not.toHaveProperty("tokenBreakdown");

    const full = await call("debug.session.read", {
      sessionKey: "agent:main:web:a",
      fullSystemPrompt: true,
      tokenAnalysis: true,
    });
    expect(full.payload).toMatchObject({
      systemPrompt: "PROMPT",
      systemPromptLength: 6,
      systemPromptEstimatedTokens: 42,
      tokenBreakdown: { total: 5 },
    });
  });

  it("returns the stored record but strips the internal lookup hint", async () => {
    files.loadSessionMeta.mockResolvedValue({ sessionId: "sid", __agentDir: "/secret", keep: 1 });
    files.resolveSessionFile.mockResolvedValue("/t/sid.jsonl");
    transcripts.readTranscript.mockResolvedValue({ entries: [], total: 0, fileBytes: 1 });
    const r = await call("debug.session.read", { sessionKey: "agent:main:web:a" });
    expect(r.payload.meta).toMatchObject({ sessionId: "sid", keep: 1 });
    expect(r.payload.meta).not.toHaveProperty("__agentDir");
  });
});

describe("the profiler pair", () => {
  // T-e8fd9d525ea9: a capture id, a server-side time limit, and the profile written 0600 under the state dir's
  // private diagnostics directory, never /tmp (the slot is infra/cpu-profile-capture.ts).
  let stateDir = "";
  let previousStateDir: string | undefined;
  beforeEach(async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "debug-profile-rpc-"));
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
  });
  afterEach(async () => {
    const { resetCpuProfileCaptureForTests } = await import("../../runtime/src/infra/cpu-profile-capture.js");
    resetCpuProfileCaptureForTests();
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    const fs = await import("node:fs");
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("refuses a stop that names no capture, and one that names an unknown capture", async () => {
    expect(await call("debug.profile.stop")).toMatchObject({ ok: false, payload: { code: "capture_id_required" } });
    expect(await call("debug.profile.stop", { captureId: "nope" })).toMatchObject({
      ok: false,
      payload: { code: "no_such_capture" },
    });
  });

  // On mai a start whose stop never came was followed by a second start, which
  // replaced the only reference to the first session: it went on profiling,
  // unreachable, until the gateway restarted.
  it("refuses a second start while a profile runs; only the starter's id stops it; the file is private", async () => {
    const first = await call("debug.profile.start");
    expect(first.ok).toBe(true);
    const captureId = first.payload.captureId as string;
    expect(captureId).toEqual(expect.any(String));

    const second = await call("debug.profile.start");
    expect(second.ok).toBe(false);
    expect(second.payload).toMatchObject({ code: "profile_already_running" });
    expect(second.payload.message).toContain("debug.profile.stop");
    expect((await call("debug.profile.stop", { captureId: "someone-else" })).ok).toBe(false);

    const stopped = await call("debug.profile.stop", { captureId });
    expect(stopped.ok).toBe(true);
    const fs = await import("node:fs");
    const path = await import("node:path");
    expect(path.dirname(stopped.payload.path)).toBe(path.join(stateDir, "diagnostics", "cpu-profiles"));
    expect(fs.statSync(stopped.payload.path).mode & 0o777).toBe(0o600);
    // A repeated stop answers with the same file rather than failing.
    expect((await call("debug.profile.stop", { captureId })).payload.path).toBe(stopped.payload.path);
    // And a new profile can start once the old one is stopped.
    const again = await call("debug.profile.start");
    expect(again.ok).toBe(true);
    expect((await call("debug.profile.stop", { captureId: again.payload.captureId })).ok).toBe(true);
  });

  it("ends a capture on its own when the client never stops it", async () => {
    const started = await call("debug.profile.start", { maxDurationMs: 50 });
    expect(started.payload.maxDurationMs).toBe(50);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const late = await call("debug.profile.stop", { captureId: started.payload.captureId });
    expect(late).toMatchObject({ ok: true, payload: { reason: "time-limit" } });
    expect((await call("debug.profile.start")).ok).toBe(true);
  });
});

describe("debug.heapsnapshot", () => {
  it("supports statusOnly without starting a snapshot and reports retention policy", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "debug-heapsnapshot-rpc-"));
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tmp;
    try {
      const r = await call("debug.heapsnapshot", { statusOnly: true });
      expect(r.ok).toBe(true);
      expect(r.payload).toMatchObject({
        status: "idle",
        snapshots: [],
        retention: {
          maxCount: 2,
          maxAgeHours: 1,
          maxTotalMB: 2048,
        },
      });
      expect(r.payload.retention.summary).toContain("kept for 1 hour");
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
