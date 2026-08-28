import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import {
  findDeletedTranscriptById,
  findDeletedTranscriptByTime,
  indexDeletedSessions,
  listSessionKeys,
  loadSessionMeta,
  loadSessionMetaPoint,
  loadSessionStore,
  parseAgentIdFromKey,
  resolveSessionFile,
} from "./session-files.js";

/**
 * The session locators against a real state dir: a shared session store
 * seeded through the facade, transcripts and deleted transcripts on disk,
 * everything resolved through OPENCLAW_STATE_DIR so the same code path a k8s
 * tenant takes is the one exercised.
 */

let stateDir: string;
let savedStateDir: string | undefined;

function agentSessionsDir(agentId: string): string {
  return path.join(stateDir, "agents", agentId, "sessions");
}

function storePath(agentId: string): string {
  return path.join(agentSessionsDir(agentId), "sessions.json");
}

async function seed(
  agentId: string,
  sessionKey: string,
  entry: Record<string, unknown>,
): Promise<void> {
  fs.mkdirSync(agentSessionsDir(agentId), { recursive: true });
  await SessionStore.upsert(storePath(agentId), sessionKey, {
    sessionId: `${agentId}-${sessionKey.replaceAll(":", "-")}`,
    updatedAt: 1,
    ...entry,
  } as never);
}

function writeTranscript(
  agentId: string,
  fileName: string,
  header: Record<string, unknown>,
): string {
  fs.mkdirSync(agentSessionsDir(agentId), { recursive: true });
  const filePath = path.join(agentSessionsDir(agentId), fileName);
  fs.writeFileSync(filePath, `${JSON.stringify(header)}\n{"type":"message"}\n`, "utf-8");
  return filePath;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-files-"));
  savedStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (savedStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = savedStateDir;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("parseAgentIdFromKey", () => {
  it("reads the agent out of an agent-scoped key, treats a bare word as an agent, and nothing else", () => {
    expect(parseAgentIdFromKey("agent:scout:direct:abc")).toBe("scout");
    expect(parseAgentIdFromKey("agent:main:subagent:x:y")).toBe("main");
    expect(parseAgentIdFromKey("main")).toBe("main");
    expect(parseAgentIdFromKey("coordinator")).toBe("coordinator");
    expect(parseAgentIdFromKey("telegram:group:1")).toBeUndefined();
    expect(parseAgentIdFromKey("bay/notes")).toBeUndefined();
    expect(parseAgentIdFromKey("agent:")).toBeUndefined();
  });
});

describe("the session store, per agent", () => {
  it("loadSessionStore merges every agent's rows and tags each with its directory", async () => {
    await seed("main", "agent:main:direct:one", { label: "One" });
    await seed("scout", "agent:scout:direct:two", { label: "Two" });
    fs.mkdirSync(path.join(stateDir, "agents", "empty"), { recursive: true });
    const store = await loadSessionStore();
    expect(Object.keys(store).sort()).toEqual(["agent:main:direct:one", "agent:scout:direct:two"]);
    expect((store["agent:main:direct:one"] as { __agentDir?: string }).__agentDir).toBe("main");
    expect((store["agent:scout:direct:two"] as { __agentDir?: string }).__agentDir).toBe("scout");
  });

  it("loadSessionStore is empty when there is no agents dir", async () => {
    fs.rmSync(path.join(stateDir, "agents"), { recursive: true, force: true });
    expect(await loadSessionStore()).toEqual({});
  });

  it("loadSessionMetaPoint answers from the key's agent, or the fallback, and refuses a bad id", async () => {
    await seed("scout", "agent:scout:direct:two", { label: "Two" });
    await seed("main", "main", { label: "Bare main" });
    await seed("scout", "telegram:group:1", { label: "Legacy" });
    expect(loadSessionMetaPoint("agent:scout:direct:two")).toMatchObject({
      label: "Two",
      __agentDir: "scout",
    });
    expect(loadSessionMetaPoint("agent:SCOUT:direct:two")).toMatchObject({ label: "Two" });
    // A bare key names its own agent: "main" is main's own store.
    expect(loadSessionMetaPoint("main")).toMatchObject({ label: "Bare main", __agentDir: "main" });
    // A key that encodes no agent needs the fallback, which must be a valid id.
    expect(loadSessionMetaPoint("telegram:group:1")).toBeUndefined();
    expect(loadSessionMetaPoint("telegram:group:1", "scout")).toMatchObject({ label: "Legacy" });
    expect(loadSessionMetaPoint("telegram:group:1", "main")).toBeUndefined();
    expect(loadSessionMetaPoint("telegram:group:1", "not a valid id!")).toBeUndefined();
    expect(loadSessionMetaPoint("agent:nobody:direct:x")).toBeUndefined();
  });

  it("loadSessionMeta falls back to a scan for keys that do not encode their agent", async () => {
    await seed("scout", "telegram:group:1", { label: "Legacy" });
    expect(await loadSessionMeta("telegram:group:1")).toMatchObject({
      label: "Legacy",
      __agentDir: "scout",
    });
    expect(await loadSessionMeta("agent:scout:direct:missing")).toBeUndefined();
  });

  it("listSessionKeys filters by agent, label and recency and sorts newest first", async () => {
    await seed("main", "agent:main:direct:old", { label: "Alpha report", updatedAt: 10 });
    await seed("main", "agent:main:direct:new", { displayName: "Beta REPORT", updatedAt: 30 });
    await seed("scout", "agent:scout:direct:mid", {
      label: "Gamma",
      updatedAt: 20,
      loadedTools: ["x"],
    });

    const all = await listSessionKeys();
    expect(all.map((s) => s.sessionKey)).toEqual([
      "agent:main:direct:new",
      "agent:scout:direct:mid",
      "agent:main:direct:old",
    ]);
    expect(all[1]).toMatchObject({ agentId: "scout", loadedTools: ["x"] });

    expect((await listSessionKeys({ agentId: "scout" })).map((s) => s.sessionKey)).toEqual([
      "agent:scout:direct:mid",
    ]);
    expect((await listSessionKeys({ labelContains: "report" })).map((s) => s.sessionKey)).toEqual([
      "agent:main:direct:new",
      "agent:main:direct:old",
    ]);
    expect((await listSessionKeys({ minUpdatedAt: 20 })).map((s) => s.sessionKey)).toEqual([
      "agent:main:direct:new",
      "agent:scout:direct:mid",
    ]);
  });
});

describe("resolveSessionFile", () => {
  it("honours an explicit sessionFile, absolute or relative to the state dir, when it exists", async () => {
    const absolute = writeTranscript("main", "explicit.jsonl", { id: "x" });
    expect(
      await resolveSessionFile({ sessionId: "x", updatedAt: 1, sessionFile: absolute }, "main"),
    ).toBe(absolute);
    const relative = path.relative(stateDir, absolute);
    expect(
      await resolveSessionFile({ sessionId: "x", updatedAt: 1, sessionFile: relative }, "main"),
    ).toBe(path.join(stateDir, relative));
  });

  it("falls back to the tagged agent dir, then the key's agent, then null", async () => {
    const scoutFile = writeTranscript("scout", "s1.jsonl", { id: "s1" });
    const meta = {
      sessionId: "s1",
      updatedAt: 1,
      sessionFile: "/nowhere/s1.jsonl",
      __agentDir: "scout",
    };
    expect(await resolveSessionFile(meta, "agent:main:direct:s1")).toBe(scoutFile);

    const mainFile = writeTranscript("main", "s2.jsonl", { id: "s2" });
    expect(
      await resolveSessionFile({ sessionId: "s2", updatedAt: 1 }, "agent:main:direct:s2"),
    ).toBe(mainFile);

    expect(
      await resolveSessionFile({ sessionId: "s3", updatedAt: 1 }, "agent:main:direct:s3"),
    ).toBeNull();
    expect(
      await resolveSessionFile({ sessionId: "s3", updatedAt: 1 }, "telegram:group:1"),
    ).toBeNull();
  });
});

describe("deleted transcripts", () => {
  it("indexes the .jsonl.deleted.* files by their header, skipping unreadable ones", async () => {
    writeTranscript("scout", "live.jsonl", { id: "live", timestamp: "2026-08-28T10:00:00Z" });
    const a = writeTranscript("scout", "a.jsonl.deleted.1", {
      id: "a",
      timestamp: "2026-08-28T10:00:00Z",
    });
    const b = writeTranscript("scout", "b.jsonl.deleted.2", {
      id: "b",
      timestamp: "2026-08-28T10:05:00Z",
    });
    fs.writeFileSync(path.join(agentSessionsDir("scout"), "c.jsonl.deleted.3"), "{not json\n");
    fs.writeFileSync(path.join(agentSessionsDir("scout"), "d.jsonl.deleted.4"), "\n");
    fs.writeFileSync(path.join(agentSessionsDir("scout"), "e.jsonl.deleted.5"), '{"id":"e"}\n');

    const index = await indexDeletedSessions("scout");
    expect(index.map((e) => e.sessionId).sort()).toEqual(["a", "b"]);
    expect(index.find((e) => e.sessionId === "a")).toEqual({
      sessionId: "a",
      filePath: a,
      startTimestamp: "2026-08-28T10:00:00Z",
      startMs: Date.parse("2026-08-28T10:00:00Z"),
    });
    expect(index.find((e) => e.sessionId === "b")?.filePath).toBe(b);
    expect(await indexDeletedSessions("nobody")).toEqual([]);
  });

  it("finds a deleted transcript by id, and the nearest one by time within tolerance", async () => {
    const a = writeTranscript("scout", "a.jsonl.deleted.1", {
      id: "a",
      timestamp: "2026-08-28T10:00:00Z",
    });
    writeTranscript("scout", "b.jsonl.deleted.2", { id: "b", timestamp: "2026-08-28T10:05:00Z" });
    expect(await findDeletedTranscriptById("scout", "a")).toBe(a);
    expect(await findDeletedTranscriptById("scout", "zzz")).toBeNull();
    expect(await findDeletedTranscriptById("nobody", "a")).toBeNull();

    const t = Date.parse("2026-08-28T10:00:20Z");
    expect((await findDeletedTranscriptByTime("scout", t))?.sessionId).toBe("a");
    expect(await findDeletedTranscriptByTime("scout", t, 5_000)).toBeNull();
    const nearB = Date.parse("2026-08-28T10:04:50Z");
    expect((await findDeletedTranscriptByTime("scout", nearB))?.sessionId).toBe("b");
    const prebuilt = await indexDeletedSessions("scout");
    expect((await findDeletedTranscriptByTime("scout", t, 30_000, prebuilt))?.sessionId).toBe("a");
  });
});
