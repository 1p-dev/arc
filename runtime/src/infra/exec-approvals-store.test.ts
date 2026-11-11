import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "./exec-approvals-test-helpers.js";

const requestJsonlSocketMock = vi.hoisted(() => vi.fn());

vi.mock("./jsonl-socket.js", () => ({
  requestJsonlSocket: (...args: unknown[]) => requestJsonlSocketMock(...args),
}));

import type { ExecApprovalsFile } from "./exec-approvals.js";

type ExecApprovalsModule = typeof import("./exec-approvals.js");

let addAllowlistEntry: ExecApprovalsModule["addAllowlistEntry"];
let ensureExecApprovals: ExecApprovalsModule["ensureExecApprovals"];
let forgetExecApprovalsAgent: ExecApprovalsModule["forgetExecApprovalsAgent"];
let mergeExecApprovalsSocketDefaults: ExecApprovalsModule["mergeExecApprovalsSocketDefaults"];
let normalizeExecApprovals: ExecApprovalsModule["normalizeExecApprovals"];
let readExecApprovalsSnapshot: ExecApprovalsModule["readExecApprovalsSnapshot"];
let recordAllowlistUse: ExecApprovalsModule["recordAllowlistUse"];
let requestExecApprovalViaSocket: ExecApprovalsModule["requestExecApprovalViaSocket"];
let resolveExecApprovalsPath: ExecApprovalsModule["resolveExecApprovalsPath"];
let resolveExecApprovalsSocketPath: ExecApprovalsModule["resolveExecApprovalsSocketPath"];

const tempDirs: string[] = [];
const originalPlayerOneHome = process.env.PLAYER_ONE_HOME;

beforeEach(async () => {
  vi.resetModules();
  ({
    addAllowlistEntry,
    ensureExecApprovals,
    forgetExecApprovalsAgent,
    mergeExecApprovalsSocketDefaults,
    normalizeExecApprovals,
    readExecApprovalsSnapshot,
    recordAllowlistUse,
    requestExecApprovalViaSocket,
    resolveExecApprovalsPath,
    resolveExecApprovalsSocketPath,
  } = await import("./exec-approvals.js"));
  requestJsonlSocketMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalPlayerOneHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = originalPlayerOneHome;
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createHomeDir(): string {
  const dir = makeTempDir();
  tempDirs.push(dir);
  process.env.PLAYER_ONE_HOME = dir;
  return dir;
}

function approvalsFilePath(homeDir: string): string {
  return path.join(homeDir, ".1p", "exec-approvals.json");
}

function readApprovalsFile(homeDir: string): ExecApprovalsFile {
  return JSON.parse(fs.readFileSync(approvalsFilePath(homeDir), "utf8")) as ExecApprovalsFile;
}

describe("exec approvals store helpers", () => {
  it("expands home-prefixed default file and socket paths", () => {
    const dir = createHomeDir();

    expect(path.normalize(resolveExecApprovalsPath())).toBe(
      path.normalize(path.join(dir, ".1p", "exec-approvals.json")),
    );
    expect(path.normalize(resolveExecApprovalsSocketPath())).toBe(
      path.normalize(path.join(dir, ".1p", "exec-approvals.sock")),
    );
  });

  it("merges socket defaults from normalized, current, and built-in fallback", () => {
    const normalized = normalizeExecApprovals({
      version: 1,
      agents: {},
      socket: { path: "/tmp/a.sock", token: "a" },
    });
    const current = normalizeExecApprovals({
      version: 1,
      agents: {},
      socket: { path: "/tmp/b.sock", token: "b" },
    });

    expect(mergeExecApprovalsSocketDefaults({ normalized, current }).socket).toEqual({
      path: "/tmp/a.sock",
      token: "a",
    });

    const merged = mergeExecApprovalsSocketDefaults({
      normalized: normalizeExecApprovals({ version: 1, agents: {} }),
      current,
    });
    expect(merged.socket).toEqual({
      path: "/tmp/b.sock",
      token: "b",
    });

    createHomeDir();
    expect(
      mergeExecApprovalsSocketDefaults({
        normalized: normalizeExecApprovals({ version: 1, agents: {} }),
      }).socket,
    ).toEqual({
      path: resolveExecApprovalsSocketPath(),
      token: "",
    });
  });

  it("returns normalized empty snapshots for missing and invalid approvals files", () => {
    const dir = createHomeDir();

    const missing = readExecApprovalsSnapshot();
    expect(missing.exists).toBe(false);
    expect(missing.raw).toBeNull();
    expect(missing.file).toEqual(normalizeExecApprovals({ version: 1, agents: {} }));
    expect(path.normalize(missing.path)).toBe(path.normalize(approvalsFilePath(dir)));

    fs.mkdirSync(path.dirname(approvalsFilePath(dir)), { recursive: true });
    fs.writeFileSync(approvalsFilePath(dir), "{invalid", "utf8");

    const invalid = readExecApprovalsSnapshot();
    expect(invalid.exists).toBe(true);
    expect(invalid.raw).toBe("{invalid");
    expect(invalid.file).toEqual(normalizeExecApprovals({ version: 1, agents: {} }));
  });

  it("ensures approvals file with default socket path and generated token", () => {
    const dir = createHomeDir();

    const ensured = ensureExecApprovals();
    const raw = fs.readFileSync(approvalsFilePath(dir), "utf8");

    expect(ensured.socket?.path).toBe(resolveExecApprovalsSocketPath());
    expect(ensured.socket?.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(raw.endsWith("\n")).toBe(true);
    expect(readApprovalsFile(dir).socket).toEqual(ensured.socket);
  });

  it("reads without rewriting: a settled approvals file is byte- and mtime-stable across ensures", () => {
    const dir = createHomeDir();
    const filePath = approvalsFilePath(dir);

    // First ensure creates it. That write is the one write this file gets.
    ensureExecApprovals();
    const settledRaw = fs.readFileSync(filePath, "utf8");
    const settledMtimeMs = fs.statSync(filePath).mtimeMs;

    // A census reads this file through `exec.approvals.get`, which ensures
    // first. An unconditional save made every such read look like a policy
    // write to anything watching the file.
    for (let read = 0; read < 3; read += 1) {
      ensureExecApprovals();
    }

    expect(fs.readFileSync(filePath, "utf8")).toBe(settledRaw);
    expect(fs.statSync(filePath).mtimeMs).toBe(settledMtimeMs);

    // Control: the write still happens when the bytes genuinely have to change.
    const withoutToken = JSON.parse(settledRaw) as ExecApprovalsFile;
    delete withoutToken.socket?.token;
    fs.writeFileSync(filePath, `${JSON.stringify(withoutToken, null, 2)}\n`, "utf8");
    const reissued = ensureExecApprovals();
    expect(reissued.socket?.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(readApprovalsFile(dir).socket?.token).toBe(reissued.socket?.token);
  });

  it("answers the same snapshot hash for the same file, however often it is read", () => {
    createHomeDir();

    ensureExecApprovals();
    const first = readExecApprovalsSnapshot();
    ensureExecApprovals();
    const second = readExecApprovalsSnapshot();

    expect(second.hash).toBe(first.hash);
    expect(second.raw).toBe(first.raw);
    expect(JSON.stringify(second.file)).toBe(JSON.stringify(first.file));
  });

  it("serialises an absent defaults or agents section as {} and never as null", () => {
    createHomeDir();

    // The documented empty-policy shape, and what every hygiene census before
    // 0.3.202 read. `normalizeExecApprovals` emits the section objects with
    // undefined members, which JSON drops, so both must serialise as `{}`.
    const normalized = normalizeExecApprovals({ version: 1, agents: {} });
    const wire = JSON.parse(JSON.stringify(normalized)) as Record<string, unknown>;

    expect(wire.defaults).toEqual({});
    expect(wire.agents).toEqual({});
    expect(wire.defaults).not.toBeNull();
    expect(wire.agents).not.toBeNull();
    expect(Object.hasOwn(wire, "defaults")).toBe(true);
    expect(Object.hasOwn(wire, "agents")).toBe(true);

    // Same answer off the file the runtime actually keeps.
    ensureExecApprovals();
    const onDisk = JSON.parse(JSON.stringify(readExecApprovalsSnapshot().file)) as Record<string, unknown>;
    expect(onDisk.defaults).toEqual({});
    expect(onDisk.agents).toEqual({});
  });

  it("adds trimmed allowlist entries once and persists generated ids", () => {
    const dir = createHomeDir();
    vi.spyOn(Date, "now").mockReturnValue(123_456);

    const approvals = ensureExecApprovals();
    addAllowlistEntry(approvals, "worker", "  /usr/bin/rg  ");
    addAllowlistEntry(approvals, "worker", "/usr/bin/rg");
    addAllowlistEntry(approvals, "worker", "   ");

    expect(readApprovalsFile(dir).agents?.worker?.allowlist).toEqual([
      expect.objectContaining({
        pattern: "/usr/bin/rg",
        lastUsedAt: 123_456,
      }),
    ]);
    expect(readApprovalsFile(dir).agents?.worker?.allowlist?.[0]?.id).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("forgets a deleted agent's mode and always-allow list, and nobody else's: the next agent of the id follows the site", async () => {
    // Nothing removed the entry when its agent was deleted, so a new agent of
    // the id ran under the old one's mode with its always-allowed commands.
    const dir = createHomeDir();
    const { resolveExecApprovalsFromFile, resolveExecPermissionMode, saveExecApprovals } =
      await import("./exec-approvals.js");
    const allow = (pattern: string) => ({ id: `id-${pattern}`, pattern });
    saveExecApprovals({
      version: 1,
      socket: { path: "/tmp/approvals.sock", token: "token" },
      defaults: { mode: "conservative" },
      agents: {
        "*": { allowlist: [allow("/usr/bin/git")] },
        coder: { mode: "everything", security: "full", allowlist: [allow("/usr/bin/rg"), allow("/usr/bin/jq")] },
        Coder: { mode: "everything" },
        writer: { mode: "most-things", allowlist: [allow("/usr/bin/pandoc")] },
      },
    });
    const before = readApprovalsFile(dir);
    expect(resolveExecPermissionMode(before, "coder")).toEqual({ mode: "everything", source: "agent" });

    expect(forgetExecApprovalsAgent("coder")).toBe(true);

    const after = readApprovalsFile(dir);
    expect(Object.keys(after.agents ?? {})).toEqual(["*", "Coder", "writer"]);
    expect(after.agents?.writer).toEqual(before.agents?.writer);
    expect(after.agents?.["*"]).toEqual(before.agents?.["*"]);
    expect(after.defaults).toEqual(before.defaults);
    expect(after.socket).toEqual(before.socket);
    // What a new agent of the id resolves to: the site's mode and the shared list alone.
    expect(resolveExecPermissionMode(after, "coder")).toEqual({ mode: "conservative", source: "site" });
    expect(resolveExecApprovalsFromFile({ file: after, agentId: "coder" }).allowlist.map((e) => e.pattern)).toEqual([
      "/usr/bin/git",
    ]);
  });

  it("writes nothing when the file holds no entry for the agent, or is absent or cannot be parsed", () => {
    const dir = createHomeDir();
    expect(forgetExecApprovalsAgent("coder")).toBe(false);
    expect(fs.existsSync(approvalsFilePath(dir))).toBe(false);

    ensureExecApprovals();
    addAllowlistEntry(ensureExecApprovals(), "writer", "/usr/bin/pandoc");
    const settled = fs.readFileSync(approvalsFilePath(dir), "utf8");
    // An object's own names are not agents.
    for (const id of ["coder", "__proto__", "constructor", "toString"]) {
      expect(forgetExecApprovalsAgent(id)).toBe(false);
    }
    expect(fs.readFileSync(approvalsFilePath(dir), "utf8")).toBe(settled);

    fs.writeFileSync(approvalsFilePath(dir), '{"version":1,"agents":{"coder":{"mode":"every');
    expect(forgetExecApprovalsAgent("coder")).toBe(false);
    expect(fs.readFileSync(approvalsFilePath(dir), "utf8")).toBe('{"version":1,"agents":{"coder":{"mode":"every');
  });

  it("records allowlist usage on the matching entry and backfills missing ids", () => {
    const dir = createHomeDir();
    vi.spyOn(Date, "now").mockReturnValue(999_000);

    const approvals: ExecApprovalsFile = {
      version: 1,
      agents: {
        main: {
          allowlist: [{ pattern: "/usr/bin/rg" }, { pattern: "/usr/bin/jq", id: "keep-id" }],
        },
      },
    };
    fs.mkdirSync(path.dirname(approvalsFilePath(dir)), { recursive: true });
    fs.writeFileSync(approvalsFilePath(dir), JSON.stringify(approvals, null, 2), "utf8");

    recordAllowlistUse(approvals, undefined, { pattern: "/usr/bin/rg" }, "/opt/homebrew/bin/rg");

    expect(readApprovalsFile(dir).agents?.main?.allowlist).toEqual([
      expect.objectContaining({
        pattern: "/usr/bin/rg",
        lastUsedAt: 999_000,
        lastResolvedPath: "/opt/homebrew/bin/rg",
      }),
      { pattern: "/usr/bin/jq", id: "keep-id" },
    ]);
    expect(readApprovalsFile(dir).agents?.main?.allowlist?.[0]?.id).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("keeps the raw command line out of the file: a recorded use stamps the time and nothing else", () => {
    const dir = createHomeDir();

    const approvals = ensureExecApprovals();
    addAllowlistEntry(approvals, "main", "/usr/bin/rg");
    recordAllowlistUse(approvals, "main", { pattern: "/usr/bin/rg" }, "/opt/homebrew/bin/rg");

    // The ruling of 2026-09-08 (learn-mode.md decision 3): this file is about
    // to hold learned patterns, so it never carries raw command text. The
    // pattern, the time and the resolved path are the whole record.
    const entry = readApprovalsFile(dir).agents?.main?.allowlist?.[0] as Record<string, unknown> | undefined;
    expect(Object.keys(entry ?? {}).toSorted()).toEqual(["id", "lastResolvedPath", "lastUsedAt", "pattern"]);
    expect(fs.readFileSync(approvalsFilePath(dir), "utf8")).not.toContain("lastUsedCommand");
  });

  it("drops a legacy lastUsedCommand on the next write, and a read alone does not touch the file", () => {
    const dir = createHomeDir();
    const filePath = approvalsFilePath(dir);

    // A file as an older build left it: the raw command line on every entry
    // that was ever used. `secret-in-the-argv` stands in for whatever a
    // command carried; a raw command line is exactly as sensitive as its
    // arguments.
    ensureExecApprovals();
    // Written as bytes, not through the store's types: the field no longer
    // exists in `ExecAllowlistEntry`, which is the point of the change.
    const settled = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    settled.agents = {
      main: {
        allowlist: [
          { id: "rg-id", pattern: "/usr/bin/rg", lastUsedAt: 1, lastUsedCommand: "rg secret-in-the-argv" },
          { id: "jq-id", pattern: "/usr/bin/jq", lastUsedAt: 2, lastUsedCommand: "jq secret-in-the-argv" },
        ],
      },
    };
    fs.writeFileSync(filePath, `${JSON.stringify(settled, null, 2)}\n`, "utf8");
    const legacyRaw = fs.readFileSync(filePath, "utf8");
    const legacyMtimeMs = fs.statSync(filePath).mtimeMs;

    // Reading is reading. `exec.approvals.get` ensures first, and normalising
    // the field away there would rewrite a legacy file on every census read --
    // the 0.3.204 defect. So the drop is on the write path, and three reads
    // leave the bytes and the mtime exactly where they were.
    for (let read = 0; read < 3; read += 1) {
      ensureExecApprovals();
    }
    readExecApprovalsSnapshot();
    expect(fs.readFileSync(filePath, "utf8")).toBe(legacyRaw);
    expect(fs.statSync(filePath).mtimeMs).toBe(legacyMtimeMs);

    // The first real write cleans the whole file, not only the entry it
    // touched: `/usr/bin/jq` is not the recorded pattern and loses its raw
    // command line too.
    vi.spyOn(Date, "now").mockReturnValue(4_242);
    recordAllowlistUse(readExecApprovalsSnapshot().file, "main", { pattern: "/usr/bin/rg" }, "/opt/homebrew/bin/rg");

    const written = fs.readFileSync(filePath, "utf8");
    expect(written).not.toContain("lastUsedCommand");
    expect(written).not.toContain("secret-in-the-argv");
    expect(readApprovalsFile(dir).agents?.main?.allowlist).toEqual([
      { id: "rg-id", pattern: "/usr/bin/rg", lastUsedAt: 4_242, lastResolvedPath: "/opt/homebrew/bin/rg" },
      { id: "jq-id", pattern: "/usr/bin/jq", lastUsedAt: 2 },
    ]);
  });

  it("returns null when approval socket credentials are missing", async () => {
    await expect(
      requestExecApprovalViaSocket({
        socketPath: "",
        token: "secret",
        request: { command: "echo hi" },
      }),
    ).resolves.toBeNull();
    await expect(
      requestExecApprovalViaSocket({
        socketPath: "/tmp/socket",
        token: "",
        request: { command: "echo hi" },
      }),
    ).resolves.toBeNull();
    expect(requestJsonlSocketMock).not.toHaveBeenCalled();
  });

  it("builds approval socket payloads and accepts decision responses only", async () => {
    requestJsonlSocketMock.mockImplementationOnce(async ({ payload, accept, timeoutMs }) => {
      expect(timeoutMs).toBe(15_000);
      const parsed = JSON.parse(payload) as {
        type: string;
        token: string;
        id: string;
        request: { command: string };
      };
      expect(parsed.type).toBe("request");
      expect(parsed.token).toBe("secret");
      expect(parsed.request).toEqual({ command: "echo hi" });
      expect(parsed.id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(accept({ type: "noop", decision: "allow-once" })).toBeUndefined();
      expect(accept({ type: "decision", decision: "allow-always" })).toBe("allow-always");
      return "deny";
    });

    await expect(
      requestExecApprovalViaSocket({
        socketPath: "/tmp/socket",
        token: "secret",
        request: { command: "echo hi" },
      }),
    ).resolves.toBe("deny");
  });
});
