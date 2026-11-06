import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Sandbox KB proxy tools -- the host-side transport that replaced the
// bind-mount share machinery (private-repo/1p/plans/sandbox-fixes/sections/01-knowledge-transport.md).
// Contract under test:
//   - resolveFileUnderRoot is the JAIL BOUNDARY for jailed-agent KB reads:
//     traversal, absolute paths, backslashes, NUL bytes, and symlink escapes
//     (file or directory component) must all fail closed, without confirming
//     anything about the world outside the granted root.
//   - readFileWindow implements the operator-specified read contract: any
//     byte offset/length, 10KB default window, explicit allow_large override
//     (hard ceiling 256KB), and trim metadata on EVERY response -- never a
//     silent clip.
//   - jailReadAccess: named/owner grants always decide; the `*` fallback is
//     honoured ONLY for audience="public" systems (internal systems default
//     `*: r:true` for intra-instance convenience -- honouring that from a
//     customer-facing jail would leak every internal engram).
//   - listFilesUnderRoot skips dot-entries and symlinks.
import {
  DEFAULT_WINDOW_BYTES,
  MAX_OVERRIDE_WINDOW_BYTES,
  byteRangeForLines,
  indexedRootForSystem,
  jailReadAccess,
  listFilesUnderRoot,
  readFileUnderRoot,
  readFileWindow,
  resolveFileUnderRoot,
} from "../../runtime/src/knowledge/sandbox-memory-search.js";
import type { MemorySystemRow } from "../../runtime/src/knowledge/memory-systems.js";

let base: string;
let root: string;
let outside: string;

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-kb-"));
  root = path.join(base, "granted-root");
  outside = path.join(base, "outside");
  fs.mkdirSync(path.join(root, "concepts", "deep"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  fs.writeFileSync(path.join(root, "policy.md"), "refund policy: 30 days\n");
  fs.writeFileSync(path.join(root, "concepts", "deep", "nested.md"), "nested fact\n");
  fs.writeFileSync(path.join(root, ".hidden.md"), "dotfile\n");
  // A shared workspace is a granted root like any other, and a jailed agent's
  // workspace has one of these in it. Sharing agent A's workspace to agent B
  // must not hand B what A's customers talked it into writing down.
  fs.writeFileSync(path.join(root, "SUGGESTIONS.md"), "JAILED AGENT NOTEBOOK\n");
  fs.writeFileSync(path.join(outside, "secret.txt"), "HOST SECRET\n");

  // Symlink escapes: a file link and a directory link, both INSIDE the
  // granted root, both pointing outside it.
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "leak-file.md"));
  fs.symlinkSync(outside, path.join(root, "leak-dir"));
  // A benign symlink that stays inside the root.
  fs.symlinkSync(path.join(root, "policy.md"), path.join(root, "alias.md"));
});

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe("resolveFileUnderRoot (jail boundary, adversarial)", () => {
  it("resolves a plain file and a nested file", async () => {
    const a = await resolveFileUnderRoot(root, "policy.md");
    expect(a.ok).toBe(true);
    const b = await resolveFileUnderRoot(root, "concepts/deep/nested.md");
    expect(b.ok).toBe(true);
    if (b.ok) expect(b.size).toBeGreaterThan(0);
  });

  it("allows './' segments that stay inside the root", async () => {
    const r = await resolveFileUnderRoot(root, "./concepts/deep/nested.md");
    expect(r.ok).toBe(true);
  });

  it("rejects '..' traversal in any position", async () => {
    for (const p of [
      "../outside/secret.txt",
      "..",
      "concepts/../../outside/secret.txt",
      "concepts/../../../../../../etc/passwd",
      "concepts/..%2F..%2Fx/../../../outside/secret.txt",
    ]) {
      const r = await resolveFileUnderRoot(root, p);
      expect(r.ok, p).toBe(false);
      if (!r.ok) expect(r.error, p).toBe("bad_path");
    }
  });

  it("rejects absolute paths (POSIX, Windows drive, tilde)", async () => {
    for (const p of ["/etc/passwd", `${outside}/secret.txt`, "C:/windows/system32", "C:\\x", "~/.ssh/id_ed25519", "~root/x"]) {
      const r = await resolveFileUnderRoot(root, p);
      expect(r.ok, p).toBe(false);
      if (!r.ok) expect(r.error, p).toBe("bad_path");
    }
  });

  it("rejects backslashes, NUL bytes, empty and oversized paths", async () => {
    for (const p of ["a\\b.md", "..\\outside\\secret.txt", "poli\0cy.md", "", "   ", `${"a/".repeat(600)}x.md`]) {
      const r = await resolveFileUnderRoot(root, p);
      expect(r.ok, JSON.stringify(p)).toBe(false);
      if (!r.ok) expect(r.error).toBe("bad_path");
    }
  });

  it("blocks a symlinked FILE pointing outside the root, without confirming the target", async () => {
    const r = await resolveFileUnderRoot(root, "leak-file.md");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe("not_found");
      expect(r.message).not.toContain("outside");
      expect(r.message).not.toContain("secret");
    }
  });

  it("blocks a symlinked DIRECTORY component escaping the root", async () => {
    const r = await resolveFileUnderRoot(root, "leak-dir/secret.txt");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("not_found");
  });

  it("allows a symlink that resolves INSIDE the root", async () => {
    const r = await resolveFileUnderRoot(root, "alias.md");
    expect(r.ok).toBe(true);
  });

  it("treats encoded separators as literal filename bytes (never decodes)", async () => {
    const r = await resolveFileUnderRoot(root, "%2e%2e%2foutside%2fsecret.txt");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("not_found");
  });

  it("rejects directories and missing files/roots distinctly", async () => {
    const dir = await resolveFileUnderRoot(root, "concepts");
    expect(!dir.ok && dir.error).toBe("not_a_file");
    const missing = await resolveFileUnderRoot(root, "no-such-file.md");
    expect(!missing.ok && missing.error).toBe("not_found");
    const noRoot = await resolveFileUnderRoot(path.join(base, "never-existed"), "x.md");
    expect(!noRoot.ok && noRoot.error).toBe("root_missing");
  });
});

describe("readFileWindow (operator read contract)", () => {
  let bigPath: string;
  const bigSize = 30_000;

  beforeAll(() => {
    // Deterministic content so slices can be compared byte-for-byte.
    const chunk = "0123456789";
    bigPath = path.join(root, "big.md");
    fs.writeFileSync(bigPath, chunk.repeat(bigSize / chunk.length));
  });

  it("defaults to a 10KB window and reports trim metadata", async () => {
    const w = await readFileWindow(bigPath, bigSize, {});
    if ("error" in w) throw new Error(w.message);
    expect(w.bytes_returned).toBe(DEFAULT_WINDOW_BYTES);
    expect(w.offset).toBe(0);
    expect(w.end_offset).toBe(DEFAULT_WINDOW_BYTES);
    expect(w.total_size).toBe(bigSize);
    expect(w.trimmed).toBe(true);
    expect(w.next_offset).toBe(DEFAULT_WINDOW_BYTES);
    expect(w.encoding).toBe("utf8");
  });

  it("reads from any byte offset for any length", async () => {
    const w = await readFileWindow(bigPath, bigSize, { offset: 7, length: 13 });
    if ("error" in w) throw new Error(w.message);
    expect(w.bytes_returned).toBe(13);
    expect(w.content).toBe("7890123456789");
    expect(w.end_offset).toBe(20);
    expect(w.trimmed).toBe(true);
  });

  it("caps a >10KB request at 10KB WITHOUT allow_large and says so", async () => {
    const w = await readFileWindow(bigPath, bigSize, { length: 20_000 });
    if ("error" in w) throw new Error(w.message);
    expect(w.bytes_returned).toBe(DEFAULT_WINDOW_BYTES);
    expect(w.window_capped).toContain("allow_large");
    expect(w.trimmed).toBe(true);
    expect(w.next_offset).toBe(DEFAULT_WINDOW_BYTES);
  });

  it("honours allow_large up to the requested length", async () => {
    const w = await readFileWindow(bigPath, bigSize, { length: 20_000, allowLarge: true });
    if ("error" in w) throw new Error(w.message);
    expect(w.bytes_returned).toBe(20_000);
    expect(w.window_capped).toBeUndefined();
    expect(w.trimmed).toBe(true);
  });

  it("enforces the hard ceiling even with allow_large", async () => {
    const hugePath = path.join(root, "huge.bin");
    const hugeSize = MAX_OVERRIDE_WINDOW_BYTES + 50_000;
    fs.writeFileSync(hugePath, Buffer.alloc(hugeSize, 0x61));
    const w = await readFileWindow(hugePath, hugeSize, { length: hugeSize, allowLarge: true });
    if ("error" in w) throw new Error(w.message);
    expect(w.bytes_returned).toBe(MAX_OVERRIDE_WINDOW_BYTES);
    expect(w.window_capped).toContain("hard ceiling");
    expect(w.trimmed).toBe(true);
  });

  it("completes cleanly at EOF (trimmed=false, next_offset=null)", async () => {
    const w = await readFileWindow(bigPath, bigSize, { offset: bigSize - 100, length: 500 });
    if ("error" in w) throw new Error(w.message);
    expect(w.bytes_returned).toBe(100);
    expect(w.end_offset).toBe(bigSize);
    expect(w.trimmed).toBe(false);
    expect(w.next_offset).toBeNull();
  });

  it("handles offset at/past EOF and empty files without erroring", async () => {
    const past = await readFileWindow(bigPath, bigSize, { offset: bigSize + 5 });
    if ("error" in past) throw new Error(past.message);
    expect(past.bytes_returned).toBe(0);
    expect(past.note).toContain("beyond end of file");

    const emptyPath = path.join(root, "empty.md");
    fs.writeFileSync(emptyPath, "");
    const empty = await readFileWindow(emptyPath, 0, {});
    if ("error" in empty) throw new Error(empty.message);
    expect(empty.bytes_returned).toBe(0);
    expect(empty.note).toContain("empty");
  });

  it("returns binary windows as base64", async () => {
    const binPath = path.join(root, "img.bin");
    const bytes = Buffer.from([0x89, 0x50, 0x00, 0x47, 0x0d, 0x0a, 0x00, 0xff]);
    fs.writeFileSync(binPath, bytes);
    const w = await readFileWindow(binPath, bytes.length, {});
    if ("error" in w) throw new Error(w.message);
    expect(w.encoding).toBe("base64");
    expect(Buffer.from(w.content, "base64").equals(bytes)).toBe(true);
  });

  it("rejects invalid offset/length", async () => {
    for (const opts of [{ offset: -1 }, { offset: 1.5 }, { length: 0 }, { length: -5 }, { length: 2.5 }]) {
      const w = await readFileWindow(bigPath, bigSize, opts);
      expect("error" in w, JSON.stringify(opts)).toBe(true);
    }
  });
});

describe("jailReadAccess (audience-aware grant checks)", () => {
  function row(params: {
    audience: "internal" | "public";
    owners?: string[];
    agents: Record<string, { r: boolean; w: boolean; s: boolean }>;
  }): MemorySystemRow {
    return {
      slug: "kb",
      workspace_path: "/w",
      system_root: "/w/memories/kb",
      audience: params.audience,
      purpose: null,
      title: null,
      summary: null,
      categories: [],
      access_json: { audience: params.audience, owners: params.owners ?? [], agents: params.agents },
      fold_project: null,
      fold_project_id: null,
      fold_endpoint_url: null,
      fold_token_var: null,
      is_legacy_engram: false,
      created_at: "",
      updated_at: "",
      last_indexed: null,
      threshold_files: 10,
      threshold_minutes: 60,
      sleep_enabled: true,
      last_sleep_at: null,
      // The rest of the registry row: jailReadAccess reads only audience and
      // access_json, but a partial row is not a row the registry ever returns.
      memory_id: "mem_kb",
      binding_version: 1,
      last_sleep_started_at: null,
      sleep_run_id: null,
      sleep_pending_snapshot: [],
      sleep_fault_at: null,
      sleep_fault_reason: null,
      space_kind: "shared",
      owner_agent_id: null,
    };
  }

  const star = (r: boolean) => ({ "*": { r, w: false, s: false } });

  it("owner and named r:true always grant", () => {
    expect(jailReadAccess(row({ audience: "internal", owners: ["bot"], agents: star(false) }), "bot")).toBe("owner");
    expect(
      jailReadAccess(row({ audience: "internal", agents: { ...star(false), bot: { r: true, w: false, s: false } } }), "bot"),
    ).toBe("named");
  });

  it("named r:false denies even on a public system with '*' r:true", () => {
    expect(
      jailReadAccess(row({ audience: "public", agents: { ...star(true), bot: { r: false, w: false, s: false } } }), "bot"),
    ).toBeNull();
  });

  it("'*' fallback grants ONLY for public audience", () => {
    expect(jailReadAccess(row({ audience: "public", agents: star(true) }), "bot")).toBe("public_fallback");
    // THE leak guard: internal systems default '*': r:true for
    // intra-instance convenience -- a jail must never inherit that.
    expect(jailReadAccess(row({ audience: "internal", agents: star(true) }), "bot")).toBeNull();
  });

  it("denies without an agent id or without any grant", () => {
    expect(jailReadAccess(row({ audience: "public", agents: star(true) }), undefined)).toBeNull();
    expect(jailReadAccess(row({ audience: "public", agents: star(false) }), "bot")).toBeNull();
  });
});

describe("listFilesUnderRoot", () => {
  it("lists regular files, skipping dot-entries and symlinks", async () => {
    const r = await listFilesUnderRoot(root);
    if ("error" in r) throw new Error(r.message);
    const names = r.files.map((f) => f.path);
    expect(names).toContain("policy.md");
    expect(names).toContain("concepts/deep/nested.md");
    expect(names).not.toContain(".hidden.md");
    expect(names).not.toContain("leak-file.md");
    expect(names).not.toContain("alias.md");
    expect(names).not.toContain("SUGGESTIONS.md");
    expect(names.some((n) => n.startsWith("leak-dir"))).toBe(false);
    expect(r.truncated).toBe(false);
  });

  it("fails closed on a missing root", async () => {
    const r = await listFilesUnderRoot(path.join(base, "gone"));
    expect("error" in r && r.error).toBe("root_missing");
  });
});

describe("the agent-write-only notebook, through a granted root", () => {
  it("reads as not present, in the same words as a name that was never written", async () => {
    const hidden = await resolveFileUnderRoot(root, "SUGGESTIONS.md");
    const missing = await resolveFileUnderRoot(root, "no-such-file.md");
    expect(hidden.ok).toBe(false);
    expect(!hidden.ok && hidden.error).toBe("not_found");
    expect(!hidden.ok && !missing.ok && hidden.message.replace("SUGGESTIONS.md", "X")).toBe(
      !missing.ok && missing.message.replace("no-such-file.md", "X"),
    );
  });

  it("is refused by every spelling that resolves to it", async () => {
    for (const spelling of ["SUGGESTIONS.md", "./SUGGESTIONS.md", "concepts/../SUGGESTIONS.md", "suggestions.md"]) {
      const r = await resolveFileUnderRoot(root, spelling);
      expect(r.ok, spelling).toBe(false);
    }
  });

  it("leaves every other granted file readable", async () => {
    const r = await resolveFileUnderRoot(root, "policy.md");
    expect(r.ok).toBe(true);
  });
});

// ── byteRangeForLines: the line -> byte mapping search hits are fetched by ──

/**
 * Added before the module moves to the runtime. A search hit reports
 * `lines: "120-160"`, and this is what turns that into a byte window so the
 * follow-up read does not page from offset 0. It streams in 64KB chunks, so
 * the cases below deliberately cross a chunk boundary: an off-by-one that only
 * shows up on the second chunk is exactly what a single-chunk fixture misses.
 */
describe("byteRangeForLines", () => {
  let linesFile: string;
  let bigFile: string;
  let noTrailingNewline: string;

  beforeAll(() => {
    linesFile = path.join(root, "lines.md");
    // 5 lines, each "line N\n"; line 1 at offset 0, line 2 at 7, and so on.
    fs.writeFileSync(linesFile, "line 1\nline 2\nline 3\nline 4\nline 5\n");
    noTrailingNewline = path.join(root, "no-eol.md");
    fs.writeFileSync(noTrailingNewline, "alpha\nbeta");
    bigFile = path.join(root, "big.md");
    // 99 padding chars + a newline = exactly 100 bytes per line, so line 1000
    // starts at byte 99,900 -- well past the 64KB chunk the scanner reads in.
    fs.writeFileSync(bigFile, Array.from({ length: 2000 }, (_, i) => `${String(i + 1).padStart(99, "x")}\n`).join(""));
  });

  it("maps an inclusive range to its byte span, terminator included", async () => {
    const span = await byteRangeForLines(linesFile, 2, 3);
    expect(span.offset).toBe(7);
    // "line 2\nline 3\n" is 14 bytes: the END line's newline is inside the span.
    expect(span.length).toBe(14);
    expect(span.startBeyondEof).toBe(false);
    expect(fs.readFileSync(linesFile).subarray(span.offset, span.offset + span.length!).toString())
      .toBe("line 2\nline 3\n");
  });

  it("starts at byte 0 for line 1 without scanning for a terminator first", async () => {
    expect((await byteRangeForLines(linesFile, 1, 1)).offset).toBe(0);
  });

  it("returns a null length when no end line is given, meaning read to EOF", async () => {
    const span = await byteRangeForLines(linesFile, 4);
    expect(span.offset).toBe(21);
    // null is the signal to the caller, not zero: zero would read nothing.
    expect(span.length).toBeNull();
  });

  it("reports a start beyond EOF rather than guessing an offset", async () => {
    const span = await byteRangeForLines(linesFile, 99, 100);
    expect(span.startBeyondEof).toBe(true);
    expect(span.length).toBe(0);
    expect(span.offset).toBe(fs.statSync(linesFile).size);
  });

  it("clamps an end line past EOF to what the file actually has", async () => {
    const span = await byteRangeForLines(linesFile, 4, 99);
    expect(span.startBeyondEof).toBe(false);
    expect(span.offset).toBe(21);
    expect(span.offset + span.length!).toBe(fs.statSync(linesFile).size);
  });

  it("handles a last line with no trailing newline", async () => {
    const span = await byteRangeForLines(noTrailingNewline, 2, 2);
    expect(span.offset).toBe(6);
    expect(fs.readFileSync(noTrailingNewline).subarray(span.offset, span.offset + span.length!).toString())
      .toBe("beta");
  });

  it("crosses the 64KB chunk boundary without losing count", async () => {
    const span = await byteRangeForLines(bigFile, 1000, 1000);
    // Line N starts at (N-1)*100 exactly, so a chunk-boundary off-by-one shows
    // up here as a shifted offset rather than as a wrong-looking string.
    expect(span.offset).toBe(999 * 100);
    expect(span.length).toBe(100);
  });
});

// ── readFileUnderRoot: the one read both KB readers share ──────────────
//
// `sandbox_search_get_file` (after its jail grant check) and
// `memory_systems.read_file` (for the operator and a harness key) both read
// through this, so the boundary and the window contract cannot drift apart.

describe("readFileUnderRoot", () => {
  let spanFile: string;

  beforeAll(() => {
    spanFile = path.join(root, "span.md");
    // 400 lines of 50 bytes: lines 1-400 are 20,000 bytes, past the 10KB window.
    fs.writeFileSync(spanFile, Array.from({ length: 400 }, (_, i) => `${String(i + 1).padStart(49, ".")}\n`).join(""));
  });

  it("reads a line range with its line facts and the window contract", async () => {
    const read = await readFileUnderRoot(root, "span.md", { lines: "2-3" });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.file).toMatchObject({ path: "span.md", line_start: 2, line_end: 3, offset: 50, bytes_returned: 100 });
    expect(read.file.content).toBe(`${"2".padStart(49, ".")}\n${"3".padStart(49, ".")}\n`);
    expect(read.spanCut).toBe(false);
  });

  it("flags a span the window cut, and reads it whole when a large read is allowed", async () => {
    const cut = await readFileUnderRoot(root, "span.md", { lines: "1-400" });
    expect(cut.ok && cut.spanCut).toBe(true);
    if (cut.ok) expect(cut.file.content.length).toBe(DEFAULT_WINDOW_BYTES);

    const whole = await readFileUnderRoot(root, "span.md", { lines: "1-400", allow_large: true });
    expect(whole.ok && whole.spanCut).toBe(false);
    if (whole.ok) expect(whole.file.content.length).toBe(20_000);
  });

  it("answers a start line past the end without reading", async () => {
    const read = await readFileUnderRoot(root, "span.md", { lines: "900-910" });
    expect(read).toEqual({
      ok: true,
      file: {
        path: "span.md",
        line_start: 900,
        line_end: 910,
        total_size: 20_000,
        content: "",
        note: "line_start 900 is beyond the end of the file (~401 lines)",
      },
      spanCut: false,
    });
  });

  it("refuses malformed lines, and lines mixed with a byte window", async () => {
    expect(await readFileUnderRoot(root, "span.md", { lines: "two-three" })).toMatchObject({ ok: false, error: "bad_lines" });
    expect(await readFileUnderRoot(root, "span.md", { lines: "3-2" })).toMatchObject({ ok: false, error: "bad_lines" });
    expect(await readFileUnderRoot(root, "span.md", { lines: "1-2", offset: 0 })).toMatchObject({
      ok: false,
      error: "bad_params",
    });
  });

  it("keeps the jail boundary: escapes and symlinks out answer before any read", async () => {
    expect(await readFileUnderRoot(root, "../outside/secret.txt", {})).toMatchObject({ ok: false, error: "bad_path" });
    const leak = await readFileUnderRoot(root, "leak-file.md", { lines: "1-1" });
    expect(leak).toMatchObject({ ok: false, error: "not_found" });
    expect(JSON.stringify(leak)).not.toContain("HOST SECRET");
  });
});

// ── indexedRootForSystem: the root that must agree with the Fold attach ──

describe("indexedRootForSystem", () => {
  it("is the parent of the inbox, which is what the Fold project indexes", () => {
    const systemRoot = path.join(root, "kb-system");
    fs.mkdirSync(path.join(systemRoot, "memory", "inbox"), { recursive: true });
    const resolved = indexedRootForSystem({ system_root: systemRoot } as MemorySystemRow);
    // Search hits carry project-root-relative file_paths, so this MUST be the
    // same directory attachFoldToMemorySystem registers as the project root.
    // If the two ever disagree, every hit resolves to the wrong file or to
    // nothing, and sandbox_search_get_file reports not_found for a file the
    // search just returned.
    expect(resolved).toBe(path.join(systemRoot, "memory"));
  });
});
