/**
 * A note's matched span, read where it lives (hydrate/span.ts): the lines of
 * the span from a local copy inside a root the search reaches, or through the
 * read action's Fold client for a Fold-only file; bounded by the read
 * ceilings; and hostile input refused before anything is read: `..`,
 * absolute paths outside the roots, percent-encoded and double-encoded
 * traversal, backslashes, URL syntax, control characters, symlinks, hard
 * links, directories, binary and oversized files, and protected paths
 * (dotfiles, secret and gateway stores, however their names are spelt, and
 * anything on disk that is not a note in prose).
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dropKeptAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";

type StubRoot = { kind: "local"; path: string } | { kind: "repo"; repo: string };
type StubSource = { id: string; type: "fold"; foldProjectId: string; config: Record<string, unknown> };

const stubs = vi.hoisted(() => ({
  readable: new Map<string, { source: StubSource; root: StubRoot | undefined }>(),
  reachable: new Map<string, StubRoot>(),
  files: new Map<string, string>(),
  reads: [] as Array<{ project: string; path: string }>,
  provenance: new Map<string, { slug: string; audience: string; owners: string[] }>(),
}));

vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../projects/store.js")>()),
  getSessionProjectId: () => "project-1",
}));
vi.mock("../../context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../context-sources/service.js")>()),
  getMemorySystemProvenanceByFoldSlug: () => stubs.provenance,
  getClientForSource: async () => ({
    readFile: async (project: string, filePath: string) => {
      stubs.reads.push({ project, path: filePath });
      const text = stubs.files.get(`${project}/${filePath}`);
      if (text === undefined) {
        throw new Error(`Fold file read failed (404): ${filePath}`);
      }
      return text;
    },
  }),
}));
vi.mock("../context-search-fanout.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-search-fanout.js")>()),
  resolveReadableFoldSource: (_agentId: string, ref: string) => stubs.readable.get(ref) ?? null,
  chatSearchableFoldSources: () => ({ ids: [...stubs.reachable.keys()], roots: stubs.reachable }),
}));

import type { Candidate } from "../context-search-candidates.js";
import { READ_CHAR_CEILING, READ_LINE_CEILING } from "../context-search-read.js";
import { SEARCH_FILE_MAX_BYTES } from "../read-limits.js";
import {
  memorySpaceLabel,
  openingOf,
  readCandidateSpan,
  spanLocationOf,
  spanOfText,
  urlSafeFoldPath,
  type SpanReadDeps,
} from "./span.js";
import { createSpanReader } from "./span.runtime.js";

function note(id: string, extra: Partial<Candidate> = {}): Candidate {
  return { kind: "memory", id, label: id, text: id, source: "fts5", sources: ["fts5"], budgetSource: "fts5", ...extra };
}
const local = (file: string, lines = "", extra: Partial<Candidate> = {}) =>
  note(`${file}${lines}`, { fileKey: file, ...extra });
const foldOnly = (slug: string, filePath: string, lines = "") =>
  note(`fold:${slug} ${filePath}${lines}`, { foldOnly: true, foldSlug: slug, source: `fold:${slug}` });

function numbered(count: number): string {
  return `${Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
}

function fakeDeps(roots: readonly string[], fold: Record<string, string> = {}) {
  const foldReads: string[] = [];
  const policyChecks: string[] = [];
  const deps: SpanReadDeps = {
    localRoots: () => roots,
    readFoldFile: async (source, relativePath) => {
      foldReads.push(`${source} ${relativePath}`);
      return fold[`${source} ${relativePath}`] ?? null;
    },
    spaceOf: () => undefined,
    assertReadable: async (realPath) => {
      policyChecks.push(realPath);
    },
  };
  return { deps, foldReads, policyChecks };
}

/** Fold paths a hostile index row could carry. */
const HOSTILE_FOLD_PATHS = [
  "../outside.md",
  "notes/../../outside.md",
  "/etc/passwd",
  "C:/Windows/win.ini",
  "a/%2e%2e/%2e%2e/%2e%2e/other/files/secret.md",
  "a/%2E%2E/b.md",
  "a/.%2e/b.md",
  "a/%252e%252e/b.md",
  "a%2f..%2fb.md",
  "a\\..\\b.md",
  "a/b.md?raw=1",
  "a/b.md#top",
  "a/\u0000b.md",
];

let tmp: string;
let root: string;
let outside: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "hydrate-span-")));
  root = path.join(tmp, "space", "memory");
  outside = path.join(tmp, "outside");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "secret.md"), "SECRET\n");
  stubs.readable.clear();
  stubs.reachable.clear();
  stubs.files.clear();
  stubs.reads.length = 0;
  stubs.provenance.clear();
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("spanLocationOf", () => {
  it("reads a local note's path and lines from its id", () => {
    expect(spanLocationOf(local("/space/memory/a.md", ":5-8"))).toEqual({
      kind: "local",
      file: "/space/memory/a.md",
      range: { start: 5, end: 8 },
    });
    expect(spanLocationOf(local("/space/memory/a.md", ":12"))?.range).toEqual({ start: 12 });
    expect(spanLocationOf(local("/space/memory/a.md"))?.range).toEqual({ start: 1 });
  });

  it("reads a Fold-only note's source, relative path and lines from its id", () => {
    expect(spanLocationOf(foldOnly("docs", "guide/a.md", ":2-3"))).toEqual({
      kind: "fold",
      source: "fold:docs",
      path: "guide/a.md",
      range: { start: 2, end: 3 },
    });
  });

  it("refuses a local path that is relative, climbs, carries a NUL or a malformed range", () => {
    expect(spanLocationOf(local("space/memory/a.md", ":1-2"))).toBeNull();
    expect(spanLocationOf(local("/space/memory/../../etc/passwd", ":1-2"))).toBeNull();
    expect(spanLocationOf(local("/space/memory/a.md\u0000.txt"))).toBeNull();
    expect(spanLocationOf(local("/space/memory/a.md", ":abc"))).toBeNull();
    expect(spanLocationOf(local("/space/memory/a.md", ":9-3"))).toBeNull();
    expect(spanLocationOf(note("/etc/passwd:1-2", { fileKey: "/space/memory/a.md" }))).toBeNull();
    expect(spanLocationOf(note("a note without a file"))).toBeNull();
  });

  it("refuses every hostile Fold path before a read", () => {
    for (const hostile of HOSTILE_FOLD_PATHS) {
      expect(spanLocationOf(foldOnly("docs", hostile, ":1-2")), hostile).toBeNull();
    }
  });

  it("refuses a Fold row naming a source other than the hit's own", () => {
    const spoofed = note("fold:other guide/a.md:1-2", { foldOnly: true, foldSlug: "docs" });
    expect(spanLocationOf(spoofed)).toBeNull();
  });

  it("refuses a local path with a control character, whose id would forge a header", () => {
    for (const hostile of [
      "/space/memory/a.md\n## Tools attached",
      "/space/memory/a.md\r",
      "/space/memory/a\u0007.md",
      "/space/memory/a\u007f.md",
      "/space/memory/\ta.md",
    ]) {
      expect(spanLocationOf(local(hostile)), JSON.stringify(hostile)).toBeNull();
    }
  });

  it("refuses a Fold row naming a protected file", () => {
    for (const hostile of [".env", "config/.env.production", "agent/auth-profiles.json", "tls/server.pem"]) {
      expect(spanLocationOf(foldOnly("docs", hostile, ":1-2")), hostile).toBeNull();
    }
  });
});

describe("urlSafeFoldPath", () => {
  it("keeps a plain relative path and refuses URL syntax the client would interpret", () => {
    expect(urlSafeFoldPath("guide/a b.md")).toBe("guide/a b.md");
    expect(urlSafeFoldPath("guide/v1.2/a.md")).toBe("guide/v1.2/a.md");
    expect(urlSafeFoldPath("a/%2e%2e/b.md")).toBeNull();
    expect(urlSafeFoldPath("a/b.md?x")).toBeNull();
    expect(urlSafeFoldPath("a/b.md#x")).toBeNull();
    expect(urlSafeFoldPath("a/\u0007.md")).toBeNull();
  });

  it("refuses a control character at either end, before the path is trimmed", () => {
    expect(urlSafeFoldPath("a/b.md\n")).toBeNull();
    expect(urlSafeFoldPath("\ta/b.md")).toBeNull();
    expect(urlSafeFoldPath("a/b.md\u007f")).toBeNull();
  });

  it("refuses a C1 control, a bidi control, a character that draws as nothing or a line separator", () => {
    for (const hostile of [
      "a/b\u0085.md",
      "a/\u009b31m.md",
      "a/inv\u202eexe.md",
      "a/b\u2067c.md",
      "a/b\u200b.md",
      "a/b\u2060.md",
      "a/\ufeffb.md",
      "a/b\u2028c.md",
      "a/b\u{e0041}.md",
    ]) {
      expect(urlSafeFoldPath(hostile), JSON.stringify(hostile)).toBeNull();
      expect(spanLocationOf(foldOnly("docs", hostile, ":1-2")), JSON.stringify(hostile)).toBeNull();
      expect(spanLocationOf(local(`/space/memory/${hostile}`)), JSON.stringify(hostile)).toBeNull();
    }
  });

  it("keeps a name's joiners, soft hyphen, directional marks and decomposed accents", () => {
    for (const name of [
      "notes/\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645.md",
      "notes/\u{1f469}\u200d\u{1f4bb} launch.md",
      "notes/Donau\u00addampf.md",
      "notes/\u05e9\u05dc\u05d5\u05dd\u200e v2.md",
      "notes/cafe\u0301.md",
    ]) {
      expect(urlSafeFoldPath(name), JSON.stringify(name)).toBe(name);
      expect(spanLocationOf(foldOnly("docs", name, ":1-2")), JSON.stringify(name)).toMatchObject({ path: name });
      expect(spanLocationOf(local(`/space/memory/${name}`)), JSON.stringify(name)).toMatchObject({ kind: "local" });
    }
  });

  it("refuses a segment that trims to a dot step or ends in a dot or a space, as Windows reads them", () => {
    for (const hostile of [
      "a/ ../b.md",
      "a/.. /b.md",
      "a/ . /b.md",
      "a/./b.md",
      "a/b.md.",
      "a/b.md ",
      "a./b.md",
      "a /b.md",
      ".env.",
    ]) {
      expect(urlSafeFoldPath(hostile), JSON.stringify(hostile)).toBeNull();
    }
  });
});

describe("spanOfText", () => {
  it("is the lines asked for, clamped to the file's end", () => {
    expect(spanOfText(numbered(20), { start: 5, end: 8 })).toBe("line 5\nline 6\nline 7\nline 8");
    expect(spanOfText(numbered(20), { start: 18, end: 40 })).toBe("line 18\nline 19\nline 20");
    expect(spanOfText(numbered(3), { start: 1 })).toBe("line 1\nline 2\nline 3");
  });

  it("is null past the end or for blank lines", () => {
    expect(spanOfText(numbered(3), { start: 4 })).toBeNull();
    expect(spanOfText("\n\n  \n", { start: 1 })).toBeNull();
  });

  it("stops at the line ceiling and says where to read on", () => {
    const span = spanOfText(numbered(READ_LINE_CEILING + 100), { start: 1, end: READ_LINE_CEILING + 100 })!;
    const lines = span.split("\n");
    expect(lines).toHaveLength(READ_LINE_CEILING + 1);
    expect(lines.at(-2)).toBe(`line ${READ_LINE_CEILING}`);
    expect(lines.at(-1)).toBe(
      `… The span is cut at line ${READ_LINE_CEILING} by the read ceiling; it runs to line ${READ_LINE_CEILING + 100}. Read on from line ${READ_LINE_CEILING + 1}.`,
    );
  });

  it("stops at the character ceiling on a whole line", () => {
    const long = Array.from({ length: 10 }, () => "x".repeat(5_000)).join("\n");
    const span = spanOfText(long, { start: 1, end: 10 })!;
    expect(span.split("\n").slice(0, -1)).toEqual(["x".repeat(5_000), "x".repeat(5_000)]);
    expect(span).toMatch(/cut at line 2 by the read ceiling; it runs to line 10\. Read on from line 3\.$/);
  });

  it("cuts a single line longer than the ceiling and says so", () => {
    const span = spanOfText("y".repeat(READ_CHAR_CEILING + 50), { start: 1 })!;
    expect(span.startsWith("y".repeat(READ_CHAR_CEILING))).toBe(true);
    expect(span).toMatch(/\n… The span is cut inside line 1 by the read ceiling; it runs to line 1\.$/);
  });
});

describe("openingOf", () => {
  it("is the text when it fits", () => {
    expect(openingOf("aaaa\nbbbb", 9)).toBe("aaaa\nbbbb");
  });

  it("keeps whole lines within the bytes", () => {
    expect(openingOf("aaaa\nbbbb\ncccc", 9)).toBe("aaaa\nbbbb");
    expect(openingOf("aaaa\nbbbb\ncccc", 12)).toBe("aaaa\nbbbb");
  });

  it("counts UTF-8 bytes and never cuts a character in half", () => {
    expect(openingOf("éé\nzz", 5)).toBe("éé");
    expect(openingOf("ééé", 5)).toBe("éé");
    expect(openingOf("😀😀", 5)).toBe("😀");
  });
});

describe("memorySpaceLabel", () => {
  const provenance = new Map([
    ["sales-fold", { slug: "sales", audience: "shared", owners: ["other"] }],
    ["mine-fold", { slug: "mine", audience: "internal", owners: ["main"] }],
  ]);

  it("names another's Space and its audience, never the caller's own internal one", () => {
    expect(memorySpaceLabel(note("x", { foldSlug: "sales-fold" }), provenance, "main")).toBe(
      "memory space sales, shared",
    );
    expect(memorySpaceLabel(note("x", { source: "fold:sales-fold" }), provenance, "main")).toBe(
      "memory space sales, shared",
    );
    expect(memorySpaceLabel(note("x", { foldSlug: "mine-fold" }), provenance, "main")).toBeUndefined();
    expect(memorySpaceLabel(note("x", { foldSlug: "unknown" }), provenance, "main")).toBeUndefined();
  });
});

describe("readCandidateSpan, a local copy", () => {
  it("reads the span's lines with a digest, the row's reference and the Space", async () => {
    const file = path.join(root, "a.md");
    await fs.writeFile(file, numbered(20));
    const { deps } = fakeDeps([root]);
    deps.spaceOf = () => "memory space sales, shared";
    const span = await readCandidateSpan(local(file, ":5-8"), deps);
    expect(span).toEqual({
      text: "line 5\nline 6\nline 7\nline 8",
      digest: expect.stringMatching(/^[0-9a-f]{16}$/),
      reference: `${file}:5-8`,
      space: "memory space sales, shared",
    });

    await fs.writeFile(file, numbered(20).replace("line 6", "line six"));
    const changed = await readCandidateSpan(local(file, ":5-8"), deps);
    expect(changed?.digest).not.toBe(span?.digest);
  });

  it("reads from the top when the id has no lines", async () => {
    const file = path.join(root, "b.md");
    await fs.writeFile(file, numbered(3));
    expect((await readCandidateSpan(local(file), fakeDeps([root]).deps))?.text).toBe("line 1\nline 2\nline 3");
  });

  it("refuses an absolute path outside every root", async () => {
    const secret = path.join(outside, "secret.md"); // secret-scan-ok: a test file's path
    expect(await readCandidateSpan(local(secret, ":1-1"), fakeDeps([root]).deps)).toBeNull();
    expect(await readCandidateSpan(local(secret, ":1-1"), fakeDeps([]).deps)).toBeNull();
    expect(await readCandidateSpan(local(secret, ":1-1"), fakeDeps(["relative/root"]).deps)).toBeNull();
  });

  it("refuses `..` and keeps percent-encoded traversal literal", async () => {
    const climbing = `${root}/../../outside/secret.md`;
    expect(await readCandidateSpan(local(climbing, ":1-1"), fakeDeps([root, tmp]).deps)).toBeNull();
    const encoded = `${root}/%2e%2e/%2e%2e/outside/secret.md`;
    expect(await readCandidateSpan(local(encoded, ":1-1"), fakeDeps([root]).deps)).toBeNull();
  });

  it.skipIf(process.platform === "win32")("refuses a symlink out of the root, and a symlinked folder", async () => {
    await fs.symlink(path.join(outside, "secret.md"), path.join(root, "link.md"));
    await fs.symlink(outside, path.join(root, "dir"));
    const deps = fakeDeps([root]).deps;
    expect(await readCandidateSpan(local(path.join(root, "link.md"), ":1-1"), deps)).toBeNull();
    expect(await readCandidateSpan(local(path.join(root, "dir", "secret.md"), ":1-1"), deps)).toBeNull();
  });

  it.skipIf(process.platform === "win32")("refuses a hard link to a file outside the root", async () => {
    await fs.link(path.join(outside, "secret.md"), path.join(root, "hard.md"));
    expect(await readCandidateSpan(local(path.join(root, "hard.md"), ":1-1"), fakeDeps([root]).deps)).toBeNull();
  });

  it("refuses a folder, a missing file, a binary file and an oversized one", async () => {
    await fs.mkdir(path.join(root, "folder.md"));
    await fs.writeFile(path.join(root, "binary.md"), Buffer.from([0x6c, 0x00, 0x69, 0x0a]));
    await fs.writeFile(path.join(root, "huge.md"), "z".repeat(SEARCH_FILE_MAX_BYTES + 1));
    const deps = fakeDeps([root]).deps;
    for (const name of ["folder.md", "missing.md", "binary.md", "huge.md"]) {
      expect(await readCandidateSpan(local(path.join(root, name), ":1-1"), deps), name).toBeNull();
    }
  });

  it("never reads a protected file inside the root, however its name is spelt, nor anything but a note", async () => {
    const hostile = [
      ".env",
      ".ENV",
      ".env.local",
      "notes/.env",
      ".git/notes.md",
      ".1p/agents/main/notes.md",
      ".openclaw/notes.md",
      "agent/auth-profiles.json",
      "AGENT/AUTH-PROFILES.JSON",
      "devices/paired.json",
      "nodes/paired.json",
      "tls/server.pem",
      "tls/server.key",
      "credentials/notes.md",
      "Credentials/notes.md",
      "SUGGESTIONS.md",
      // Unicode variants: a fullwidth dot or name, a character that draws as nothing.
      "．env.md",
      ".ｅｎｖ",
      "ｃｒｅｄｅｎｔｉａｌｓ/notes.md",
      "​.env.md",
      "creden­tials/notes.md",
      // Not prose: source, config, scripts, a backup of a note.
      "src/index.ts",
      "config.json",
      "deploy.sh",
      "notes.md.bak",
    ];
    for (const name of hostile) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), "SECRET=1\n");
    }
    const { deps, policyChecks } = fakeDeps([root]);
    for (const name of hostile) {
      expect(await readCandidateSpan(local(path.join(root, name), ":1-1"), deps), name).toBeNull();
    }
    expect(policyChecks).toEqual([]);
  });

  it("reads a note in each prose extension, and one whose root sits under a dot folder", async () => {
    const names = ["a.md", "b.markdown", "c.txt", "d.rst", "e.adoc", "README.MD", "inbox/2026-11-07 sales.md"];
    for (const name of names) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), "a note\n");
    }
    const { deps, policyChecks } = fakeDeps([root]);
    for (const name of names) {
      expect((await readCandidateSpan(local(path.join(root, name)), deps))?.text, name).toBe("a note");
    }
    expect(policyChecks).toHaveLength(names.length);

    const dotted = path.join(tmp, ".1p", "space", "memory");
    await fs.mkdir(dotted, { recursive: true });
    await fs.writeFile(path.join(dotted, "a.md"), "under a dot folder\n");
    const read = await readCandidateSpan(local(path.join(dotted, "a.md")), fakeDeps([dotted]).deps);
    expect(read?.text).toBe("under a dot folder");
  });

  it.skipIf(process.platform === "win32")(
    "refuses a folder link inside the root that leads to a dot folder",
    async () => {
      await fs.mkdir(path.join(root, ".private"));
      await fs.writeFile(path.join(root, ".private", "a.md"), "PRIVATE\n");
      await fs.symlink(path.join(root, ".private"), path.join(root, "docs"));
      // The same link to a plain folder is followed, so the refusal is the opened path's.
      await fs.mkdir(path.join(root, "plain"));
      await fs.writeFile(path.join(root, "plain", "a.md"), "PLAIN\n");
      await fs.symlink(path.join(root, "plain"), path.join(root, "linked"));
      const deps = fakeDeps([root]).deps;
      expect((await readCandidateSpan(local(path.join(root, "linked", "a.md")), deps))?.text).toBe("PLAIN");
      expect(await readCandidateSpan(local(path.join(root, "docs", "a.md")), deps)).toBeNull();
    },
  );

  it("refuses a file the file tools' policy refuses, checked on the opened file's real path", async () => {
    const file = path.join(root, "a.md");
    await fs.writeFile(file, "a note\n");
    const { deps } = fakeDeps([root]);
    const checked: string[] = [];
    deps.assertReadable = async (realPath) => {
      checked.push(realPath);
      throw new Error("protected gateway path");
    };
    expect(await readCandidateSpan(local(file), deps)).toBeNull();
    expect(checked).toEqual([file]);
  });
});

describe("readCandidateSpan, a Fold-only file", () => {
  it("reads through the source with the relative path and cuts the span", async () => {
    const { deps, foldReads } = fakeDeps([], { "fold:docs guide/a.md": numbered(10) });
    const span = await readCandidateSpan(foldOnly("docs", "guide/a.md", ":2-3"), deps);
    expect(span?.text).toBe("line 2\nline 3");
    expect(span?.reference).toBe("fold:docs guide/a.md:2-3");
    expect(foldReads).toEqual(["fold:docs guide/a.md"]);
  });

  it("is null when the source will not give the file", async () => {
    expect(await readCandidateSpan(foldOnly("docs", "guide/none.md", ":1-2"), fakeDeps([]).deps)).toBeNull();
  });

  it("never sends a hostile path to the source", async () => {
    const { deps, foldReads } = fakeDeps([]);
    for (const hostile of HOSTILE_FOLD_PATHS) {
      expect(await readCandidateSpan(foldOnly("docs", hostile, ":1-2"), deps), hostile).toBeNull();
    }
    expect(foldReads).toEqual([]);
  });

  it("never asks the source for a protected file, however its name is spelt", async () => {
    const { deps, foldReads } = fakeDeps([]);
    const protectedPaths = [
      ".env",
      ".ENV",
      "app/.env.production",
      ".github/notes.md",
      "agent/auth-profiles.json",
      "Agent/Auth-Profiles.JSON",
      "devices/paired.json",
      "tls/server.key",
      "credentials/notes.md",
      "SUGGESTIONS.md",
      "．env",
      "ｃｒｅｄｅｎｔｉａｌｓ/notes.md",
      "a/b.md.",
    ];
    for (const hostile of protectedPaths) {
      expect(await readCandidateSpan(foldOnly("docs", hostile, ":1-2"), deps), hostile).toBeNull();
    }
    expect(foldReads).toEqual([]);
  });

  it("leaves a Fold-only source file as a pointer: a span is memory in prose wherever it lives", async () => {
    const { deps, foldReads } = fakeDeps([], {
      "fold:docs src/index.ts": "export const a = 1;\n",
      "fold:docs notes/decision.md": "One bot per tenant.\n",
    });
    expect(await readCandidateSpan(foldOnly("docs", "src/index.ts", ":1-1"), deps)).toBeNull();
    expect(foldReads).toEqual([]);
    expect((await readCandidateSpan(foldOnly("docs", "notes/decision.md", ":1-1"), deps))?.text).toBe(
      "One bot per tenant.",
    );
  });
});

describe("createSpanReader: the read action's access", () => {
  const docs: StubSource = { id: "src-docs", type: "fold", foldProjectId: "proj-docs", config: {} };

  it("opens a Fold-only file only through a source this chat can search", async () => {
    stubs.files.set("proj-docs/guide/a.md", numbered(5));
    const candidate = foldOnly("docs", "guide/a.md", ":1-2");
    expect(await createSpanReader({ agentId: "main", sessionKey: "s" })(candidate)).toBeNull();
    expect(stubs.reads).toEqual([]);

    stubs.readable.set("fold:docs", { source: docs, root: { kind: "repo", repo: "o/r" } });
    const span = await createSpanReader({ agentId: "main", sessionKey: "s" })(candidate);
    expect(span?.text).toBe("line 1\nline 2");
    expect(stubs.reads).toEqual([{ project: "proj-docs", path: "guide/a.md" }]);
  });

  it("keeps a Fold hit's local copy inside its own source's root", async () => {
    const mine = path.join(root, "a.md");
    await fs.writeFile(mine, numbered(4));
    stubs.readable.set("fold:space", { source: docs, root: { kind: "local", path: root } });
    stubs.reachable.set("src-outside", { kind: "local", path: outside });
    stubs.provenance.set("space", { slug: "sales", audience: "shared", owners: ["other"] });
    const read = createSpanReader({ agentId: "main", sessionKey: "s" });

    const span = await read(local(mine, ":2-3", { foldSlug: "space", source: "fold:space" }));
    expect(span).toMatchObject({ text: "line 2\nline 3", space: "memory space sales, shared" });
    const elsewhere = local(path.join(outside, "secret.md"), ":1-1", { foldSlug: "space", source: "fold:space" });
    expect(await read(elsewhere)).toBeNull();
  });

  it("reads a full-text workspace file under a root the search reaches, and nowhere else", async () => {
    const workspace = path.join(tmp, "workspace");
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, "plan.md"), numbered(2));
    stubs.reachable.set("src-workspace", { kind: "local", path: workspace });
    stubs.reachable.set("src-repo", { kind: "repo", repo: "o/r" });
    const read = createSpanReader({ agentId: "main" });

    expect((await read(local(path.join(workspace, "plan.md"))))?.text).toBe("line 1\nline 2");
    expect(await read(local(path.join(outside, "secret.md")))).toBeNull();
  });

  it("refuses a gateway store the file tools' policy protects, even one named like a note", async () => {
    // `devices/notes.md` passes every rule by name; only the policy, which
    // knows where the device pairing store lives, refuses it.
    const stateDir = path.join(tmp, "state");
    await fs.mkdir(path.join(stateDir, "devices"), { recursive: true });
    await fs.mkdir(path.join(stateDir, "notes"), { recursive: true });
    await fs.writeFile(path.join(stateDir, "devices", "notes.md"), "TOKEN\n");
    await fs.writeFile(path.join(stateDir, "notes", "a.md"), "a note\n");
    stubs.reachable.set("src-state", { kind: "local", path: stateDir });
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    dropKeptAgentProtectedPathPolicy();
    try {
      const read = createSpanReader({ agentId: "main" });
      expect((await read(local(path.join(stateDir, "notes", "a.md"))))?.text).toBe("a note");
      expect(await read(local(path.join(stateDir, "devices", "notes.md")))).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      dropKeptAgentProtectedPathPolicy();
    }
  });
});
