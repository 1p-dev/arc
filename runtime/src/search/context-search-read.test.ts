/**
 * `context_search({ action: "read", source, path, lines })`: opening a file
 * that exists only inside Fold (operator decision, 2026-09-25). A ranked row
 * for such a file is `fold:<slug> <path>:<lines>`, which maps straight onto the
 * call. Access follows the search's own source policy and never widens it;
 * the path stays inside the Fold project; a long read says how to go on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  allowed: new Set<string>(),
  files: new Map<string, string>(),
  reads: [] as Array<{ project: string; path: string }>,
  provenance: new Map<string, { slug: string; indexedRoot: string }>(),
  extraSources: [] as Array<ReturnType<typeof foldSource>>,
}));

vi.mock("../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projects/store.js")>()),
  getSessionProjectId: () => undefined,
}));
vi.mock("../context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-sources/service.js")>()),
  listSources: () => [...SOURCES, ...stubs.extraSources],
  getSource: (id: string) => [...SOURCES, ...stubs.extraSources].find((source) => source.id === id),
  getContextSourceResourceSnapshot: () => ({
    memories: [],
    workspaces: [],
    memoryProvenanceByFoldSlug: stubs.provenance,
  }),
  getClientForSource: async () => ({
    readFile: async (project: string, path: string) => {
      stubs.reads.push({ project, path });
      const text = stubs.files.get(`${project}/${path}`);
      if (text === undefined) {
        throw new Error(`Fold file read failed (404): ${path}`);
      }
      return text;
    },
  }),
}));
vi.mock("./context-search-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./context-search-scope.js")>()),
  buildContextSearchResourceScope: () => ({}),
  resolveContextSearchSources: (
    _agentId: string,
    _sources: unknown,
    _scope: unknown,
    selection: { kind: string; sourceIds?: string[] },
  ) => {
    const ids = selection.kind === "explicit" ? (selection.sourceIds ?? []) : [...stubs.allowed];
    return {
      allowedSourceIds: ids.filter((id) => stubs.allowed.has(id)),
      rejected: ids.filter((id) => !stubs.allowed.has(id)).map((sourceId) => ({ sourceId, reason: "not_connected" })),
    };
  },
}));

import { buildCandidates } from "./context-search-candidates.js";
import {
  parseFoldRowId,
  parseReadLines,
  READ_CHAR_CEILING,
  READ_LINE_CEILING,
  renderFoldRead,
  safeFoldPath,
} from "./context-search-read.js";
import { createContextSearchTool } from "./context-search.js";

function foldSource(id: string, slug: string, extraConfig: Record<string, unknown> = {}) {
  return {
    id,
    type: "fold" as const,
    name: slug,
    description: null,
    config: { slug, projectId: `project-${slug}`, ...extraConfig },
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

const SOURCES = [
  foldSource("fold:player-one", "player-one"),
  foldSource("fold:secret-team", "secret-team"),
  foldSource("fold:mai", "mai"),
  foldSource("fold:engram", "engram"),
  foldSource("fold:zz-mem", "zz-mem"),
];

const tool = createContextSearchTool("main", "/ws/agent", "agent:main:aa:read");

async function read(params: Record<string, unknown>): Promise<string> {
  return (await tool.execute("call-1", { action: "read", ...params })) as unknown as string;
}

function numbered(n: number): string {
  return Array.from({ length: n }, (_, index) => `line ${index + 1}`).join("\n");
}

beforeEach(() => {
  stubs.allowed = new Set(["fold:player-one"]);
  stubs.files = new Map([
    ["project-player-one/planning/models/remote.md", numbered(40)],
    ["project-player-one/big.md", numbered(1000)],
  ]);
  stubs.reads = [];
  stubs.provenance = new Map();
  stubs.extraSources = [];
});

describe("the path stays inside the Fold project", () => {
  it("takes a relative path and normalises it", () => {
    expect(safeFoldPath("planning/models/remote.md")).toBe("planning/models/remote.md");
    expect(safeFoldPath("./planning//models/remote.md")).toBe("planning/models/remote.md");
  });

  it("refuses absolute paths, parent segments and anything that leaves the project", () => {
    for (const bad of ["/etc/passwd", "../x", "a/../../x", "planning/../../x", "..", "", "   ", "C:/x", "a\\..\\x"]) {
      expect(safeFoldPath(bad), bad).toBeNull();
    }
  });

  it("refuses percent-encoded traversal, query and fragment markers and control characters (2026-11-07)", () => {
    // `%2e%2e` read as `..` once the path reached `new URL`, and `?` ended the
    // path there, so a path that passed the check named another project's file.
    for (const bad of [
      "a/%2e%2e/%2e%2e/other/secret",
      "a/%2E%2E/x",
      "a%2fb",
      "a/b?x=1",
      "a/b#frag",
      "a/b\u0000c",
      "a/\tb",
    ]) {
      expect(safeFoldPath(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("refuses a C1 control, a bidi control, a character that draws as nothing and a line separator", () => {
    // Tighter than the C0-and-DEL check it replaced: each of these draws a
    // name as something it is not, or starts a terminal escape (U+009B).
    for (const bad of [
      "a/b\u0085c",
      "a/\u009b31m",
      "a/inv\u202eexe.md",
      "a/b\u2066c",
      "a/b\u200bc",
      "a/b\u2060c",
      "a/b\u2028c",
      "a/\ufeffb",
      "a/b\u{e0041}c",
    ]) {
      expect(safeFoldPath(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(safeFoldPath("notes/café 笔记.md")).toBe("notes/café 笔记.md");
  });

  it("reads a name that holds a joiner, a soft hyphen, a directional mark or a decomposed accent", async () => {
    // Real names in Persian, an emoji sequence, German and Hebrew, and an
    // accent as macOS writes it: none of these may be refused (2026-11-20).
    const names = [
      "notes/\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645.md",
      "notes/\u{1f469}\u200d\u{1f4bb} launch.md",
      "notes/Donau\u00addampf.md",
      "notes/\u05e9\u05dc\u05d5\u05dd\u200e v2.md",
      "notes/cafe\u0301.md",
    ];
    for (const name of names) {
      stubs.files.set(`project-player-one/${name}`, "the note\n");
      expect(safeFoldPath(name), JSON.stringify(name)).toBe(name);
      const out = await read({ source: "fold:player-one", path: name });
      expect(out.split("\n")[0], JSON.stringify(name)).toBe(`fold:player-one ${name}:1-1 (1 lines)`);
    }
    expect(stubs.reads.map((entry) => entry.path)).toEqual(names);
  });

  it("refuses such a path before asking Fold anything", async () => {
    const out = await read({ source: "fold:player-one", path: "../../etc/passwd" });
    expect(out).toBe(
      'context_search: error | read takes a path inside the Fold project, relative and without `..`: "../../etc/passwd"',
    );
    expect(stubs.reads).toEqual([]);
  });
});

describe("access follows the search's source policy", () => {
  it("refuses a source the agent could not search, saying what to do instead (#868)", async () => {
    const out = await read({ source: "fold:secret-team", path: "notes.md" });
    expect(out).toBe(
      "context_search: error | fold:secret-team isn't searchable from this chat. A row with a local path opens with the read tool; the read action is only for rows shown as `fold:<slug> <path>`. Searchable here: fold:player-one.",
    );
    expect(stubs.reads).toEqual([]);
  });

  it("refuses a source that does not exist the same way", async () => {
    expect(await read({ source: "fold:nowhere", path: "notes.md" })).toMatch(
      /^context_search: error \| fold:nowhere isn't searchable from this chat\. /,
    );
  });

  it("reads through the source's own Fold project", async () => {
    await read({ source: "fold:player-one", path: "planning/models/remote.md", lines: "2-3" });
    expect(stubs.reads).toEqual([{ project: "project-player-one", path: "planning/models/remote.md" }]);
  });
});

describe("a guessed source whose file this chat can reach under another (#868)", () => {
  // Live: a memory row showed /workspaces/main/fold/engram/concepts/...; the
  // agent guessed fold:engram, while the file is main's own memory, fold:mai.
  let root: string;
  beforeEach(async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "read-guess-"));
    fs.mkdirSync(nodePath.join(root, "concepts", "people"), { recursive: true });
    fs.writeFileSync(nodePath.join(root, "concepts", "people", "frank.md"), "Frank\nprefers short answers\n");
    stubs.allowed = new Set(["fold:mai"]);
    stubs.provenance = new Map([["mai", { slug: "mai", indexedRoot: root }]]);
  });

  it("reads it from the source that holds it, and says which", async () => {
    const out = await read({ source: "fold:engram", path: "concepts/people/frank.md" });
    expect(out).toBe(
      [
        "fold:engram isn't searchable from this chat; concepts/people/frank.md is read from fold:mai, which holds it. A row with a local path opens with the read tool.",
        "fold:mai concepts/people/frank.md:1-2 (2 lines)",
        "1  Frank",
        "2  prefers short answers",
      ].join("\n"),
    );
    // Never through the guessed source's Fold project.
    expect(stubs.reads).toEqual([]);
  });

  it("finds the file under a folder named for the guessed source, the one the guess dropped", async () => {
    // Live, mai: the agent read fold:engram concepts/content/last-train-to-utopia.md;
    // the file is <fold:mai root>/engram/concepts/content/last-train-to-utopia.md.
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    fs.mkdirSync(nodePath.join(root, "engram", "concepts", "content"), { recursive: true });
    fs.writeFileSync(
      nodePath.join(root, "engram", "concepts", "content", "last-train-to-utopia.md"),
      "Last Train to Utopia\nA novel.\n",
    );
    const out = await read({ source: "fold:engram", path: "concepts/content/last-train-to-utopia.md" });
    expect(out).toBe(
      [
        "fold:engram isn't searchable from this chat; engram/concepts/content/last-train-to-utopia.md is read from fold:mai, which holds it. A row with a local path opens with the read tool.",
        "fold:mai engram/concepts/content/last-train-to-utopia.md:1-2 (2 lines)",
        "1  Last Train to Utopia",
        "2  A novel.",
      ].join("\n"),
    );
    expect(stubs.reads).toEqual([]);
  });

  it("never follows a link out of the reachable root", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const outside = fs.mkdtempSync(nodePath.join(os.tmpdir(), "read-outside-"));
    fs.writeFileSync(nodePath.join(outside, "secret.md"), "secret\n");
    fs.symlinkSync(nodePath.join(outside, "secret.md"), nodePath.join(root, "secret.md"));
    const out = await read({ source: "fold:engram", path: "secret.md" });
    expect(out).toMatch(/^context_search: error \| fold:engram isn't searchable from this chat\. /);
    expect(out).not.toContain("secret\n");
  });

  it("reads an absolute path from the reachable root that contains it, and from no other", async () => {
    const out = await read({ source: "fold:engram", path: `${root}/concepts/people/frank.md` });
    expect(out.split("\n")[0]).toBe(
      "fold:engram isn't searchable from this chat; concepts/people/frank.md is read from fold:mai, which holds it. A row with a local path opens with the read tool.",
    );
    const fs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const outside = fs.mkdtempSync(nodePath.join(os.tmpdir(), "read-outside-"));
    fs.mkdirSync(nodePath.join(outside, "concepts", "people"), { recursive: true });
    fs.writeFileSync(nodePath.join(outside, "concepts", "people", "frank.md"), "not this one\n");
    expect(
      await read({ source: "fold:engram", path: nodePath.join(outside, "concepts", "people", "frank.md") }),
    ).toMatch(/^context_search: error \| fold:engram isn't searchable from this chat\. /);
    expect(stubs.reads).toEqual([]);
  });

  // Live, mai, 2026-11-17: a memory row showed main's own note at its path on
  // the host, with no source, and the read of that path alone was refused.
  it("reads a memory row's absolute path with no source from the reachable root that holds it", async () => {
    const out = await read({ path: `${root}/concepts/people/frank.md`, lines: "2" });
    expect(out).toBe(["fold:mai concepts/people/frank.md:2-2 (2 lines)", "2  prefers short answers"].join("\n"));
    expect(stubs.reads).toEqual([]);
  });

  it("still needs a source for a relative path or a path no reachable root holds", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const outside = fs.mkdtempSync(nodePath.join(os.tmpdir(), "read-outside-"));
    fs.writeFileSync(nodePath.join(outside, "secret.md"), "secret\n");
    const needsSource =
      'context_search: error | read needs `source`, the "fold:<slug>" a row names, and `path`. A row that shows a local path and no source opens with the read tool.';
    for (const path of [
      "concepts/people/frank.md",
      nodePath.join(outside, "secret.md"),
      `${root}/../${nodePath.basename(outside)}/secret.md`,
      "/etc/passwd",
    ]) {
      expect(await read({ path })).toBe(needsSource);
    }
    expect(await read({})).toBe(needsSource);
    expect(stubs.reads).toEqual([]);
  });

  it("names the source that holds a path it cannot read on this host, and never follows a link out", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const outside = fs.mkdtempSync(nodePath.join(os.tmpdir(), "read-outside-"));
    fs.writeFileSync(nodePath.join(outside, "secret.md"), "secret\n");
    fs.symlinkSync(nodePath.join(outside, "secret.md"), nodePath.join(root, "linked.md"));
    for (const path of [`${root}/linked.md`, `${root}/concepts/people/gone.md`]) {
      const out = await read({ path });
      expect(out).toBe(
        `context_search: error | ${path} is in fold:mai, and no readable file is there on this host. To read Fold's copy, call again with source: "fold:mai".`,
      );
      expect(out).not.toContain("secret\n");
    }
    expect(stubs.reads).toEqual([]);
  });

  it("refuses as before when no reachable root holds the path", async () => {
    expect(await read({ source: "fold:engram", path: "concepts/people/nobody.md" })).toBe(
      "context_search: error | fold:engram isn't searchable from this chat. A row with a local path opens with the read tool; the read action is only for rows shown as `fold:<slug> <path>`. Searchable here: fold:mai.",
    );
  });
});

describe("lines", () => {
  it("parses a range or a starting line, and refuses anything else", () => {
    expect(parseReadLines(undefined)).toEqual({ start: 1 });
    expect(parseReadLines("120-160")).toEqual({ start: 120, end: 160 });
    expect(parseReadLines(" 7 ")).toEqual({ start: 7 });
    for (const bad of ["0-3", "5-2", "a-b", "-3", "3-", "1.5"]) {
      expect(parseReadLines(bad), bad).toBeNull();
    }
  });

  it("returns the inclusive range, numbered", async () => {
    expect(await read({ source: "fold:player-one", path: "planning/models/remote.md", lines: "2-4" })).toBe(
      ["fold:player-one planning/models/remote.md:2-4 (40 lines)", " 2  line 2", " 3  line 3", " 4  line 4"].join("\n"),
    );
  });

  it("starts from the top without lines", async () => {
    const out = await read({ source: "fold:player-one", path: "planning/models/remote.md" });
    expect(out.split("\n")[0]).toBe("fold:player-one planning/models/remote.md:1-40 (40 lines)");
    expect(out.split("\n")[1]).toBe(" 1  line 1");
    expect(out.split("\n")).toHaveLength(41);
  });

  it("stops at the ceiling and says how to read on", async () => {
    const out = await read({ source: "fold:player-one", path: "big.md" });
    const lines = out.split("\n");
    expect(lines[0]).toBe(`fold:player-one big.md:1-${READ_LINE_CEILING} (1000 lines)`);
    expect(out).toContain(`\n ${READ_LINE_CEILING}  line ${READ_LINE_CEILING}\n`);
    expect(out).not.toContain(`  line ${READ_LINE_CEILING + 1}`);
    expect(out).toContain(`Call again with lines: "${READ_LINE_CEILING + 1}-${READ_LINE_CEILING * 2}".`);
    expect(out).toContain("This file is truncated at");
  });

  it("holds the character ceiling too, at a whole line", () => {
    const wide = Array.from({ length: 200 }, (_, index) => `${index + 1} ${"x".repeat(200)}`).join("\n");
    const out = renderFoldRead({ source: "fold:a", path: "wide.md", text: wide, range: { start: 1 } });
    const shown = out.split("\n").filter((line) => /^ *\d+ {2}/.test(line));
    expect(shown.join("\n").length).toBeLessThanOrEqual(READ_CHAR_CEILING);
    const last = Number(/^ *(\d+)/.exec(shown.at(-1)!)![1]);
    expect(out.split("\n")[0]).toBe(`fold:a wide.md:1-${last} (200 lines)`);
    expect(out).toContain(`Call again with lines: "${last + 1}-${last + READ_LINE_CEILING}".`);
  });

  it("says so when the range starts past the end", async () => {
    expect(await read({ source: "fold:player-one", path: "planning/models/remote.md", lines: "50-60" })).toBe(
      "context_search: error | fold:player-one planning/models/remote.md has 40 lines; lines 50-60 are past the end.",
    );
  });
});

describe("a missing file", () => {
  it("names the source, the path, and what its paths are relative to", async () => {
    expect(await read({ source: "fold:player-one", path: "planning/gone.md" })).toBe(
      "context_search: error | fold:player-one has no file planning/gone.md. fold:player-one paths are relative to the root of its Fold project.",
    );
  });
});

describe("a Memory Space's file, in the forms a search shows it (v0.3.282 shakedown)", () => {
  // A Space's Fold project indexes its memory folder, so Fold's paths are
  // relative to <space>/memory. The search row shows the absolute path, and
  // an agent that knows the layout writes memory/inbox/<file>; live, that
  // answered "has no file" and the agent gave up on the read action.
  const space = "/home/node/.1p/workspaces/memory-systems/memories/zz-mem";
  const root = `${space}/memory`;
  beforeEach(() => {
    stubs.allowed = new Set(["fold:zz-mem"]);
    stubs.provenance = new Map([["zz-mem", { slug: "zz-mem", indexedRoot: root }]]);
    stubs.files.set("project-zz-mem/inbox/marigold.md", "marigold-7351\nthird pier\n");
  });

  it("reads Fold's own form, relative to the memory folder", async () => {
    expect(await read({ source: "fold:zz-mem", path: "inbox/marigold.md" })).toBe(
      ["fold:zz-mem inbox/marigold.md:1-2 (2 lines)", "1  marigold-7351", "2  third pier"].join("\n"),
    );
  });

  it("reads the absolute path a search row shows", async () => {
    const out = await read({ source: "fold:zz-mem", path: `${root}/inbox/marigold.md`, lines: "2" });
    expect(out).toBe(["fold:zz-mem inbox/marigold.md:2-2 (2 lines)", "2  third pier"].join("\n"));
    expect(stubs.reads).toEqual([{ project: "project-zz-mem", path: "inbox/marigold.md" }]);
  });

  it("reads a path written from the Space's own folder", async () => {
    const out = await read({ source: "fold:zz-mem", path: "memory/inbox/marigold.md" });
    expect(out.split("\n")[0]).toBe("fold:zz-mem inbox/marigold.md:1-2 (2 lines)");
    // Fold's form first, so a real memory/ folder inside the Space still wins.
    expect(stubs.reads.map((entry) => entry.path)).toEqual(["memory/inbox/marigold.md", "inbox/marigold.md"]);
  });

  it("names the folder its paths are relative to when the file is missing", async () => {
    expect(await read({ source: "fold:zz-mem", path: "memory/inbox/gone.md" })).toBe(
      `context_search: error | memory/inbox/gone.md is not in fold:zz-mem. If a search returned it, the note was moved or deleted after it was indexed: search again for its new place. fold:zz-mem paths are relative to ${root}, the folder it indexes (an absolute path inside that folder works too).`,
    );
  });

  it("refuses any absolute path outside the indexed folder, before asking Fold", async () => {
    for (const outside of [
      "/etc/passwd",
      `${root}/../../other-space/memory/inbox/x.md`,
      `${root}/../system/settings.json`,
      `${space}/system/access.json`,
      `${root}-evil/inbox/x.md`,
      "/home/node/.1p/workspaces/memory-systems/memories/other-space/memory/inbox/x.md",
      root,
    ]) {
      const out = await read({ source: "fold:zz-mem", path: outside });
      expect(out, outside).toBe(
        `context_search: error | "${outside}" is not inside "fold:zz-mem". fold:zz-mem paths are relative to ${root}, the folder it indexes (an absolute path inside that folder works too).`,
      );
    }
    expect(stubs.reads).toEqual([]);
  });

  it("still refuses a relative path that climbs out", async () => {
    expect(await read({ source: "fold:zz-mem", path: "memory/../system/settings.json" })).toMatch(
      /^context_search: error \| read takes a path inside the Fold project, relative and without `\.\.`/,
    );
    expect(stubs.reads).toEqual([]);
  });

  it("takes no absolute path for a source with no folder on this host", async () => {
    stubs.allowed = new Set(["fold:player-one"]);
    expect(await read({ source: "fold:player-one", path: "/srv/player-one/planning/models/remote.md" })).toBe(
      'context_search: error | "/srv/player-one/planning/models/remote.md" is not inside "fold:player-one". fold:player-one paths are relative to the root of its Fold project.',
    );
    expect(stubs.reads).toEqual([]);
  });
});

describe("a local Memory Space reads from disk across layouts and root spellings (T-5a19c7e3d2f8)", () => {
  let tmpBase: string;

  beforeEach(async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    tmpBase = fs.mkdtempSync(nodePath.join(os.tmpdir(), "read-local-space-"));
    stubs.allowed = new Set(["fold:zz-mem"]);
    stubs.files = new Map();
    stubs.reads = [];
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    const fs = await import("node:fs");
    if (tmpBase) {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("reads an unindexed or edited note from disk in the canonical memory/ layout without asking Fold", async () => {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const space = nodePath.join(tmpBase, "div-arc-runtime");
    const indexedRoot = nodePath.join(space, "memory");
    fs.mkdirSync(nodePath.join(indexedRoot, "inbox"), { recursive: true });
    fs.writeFileSync(nodePath.join(indexedRoot, "inbox", "fresh.md"), "line one\nupdated after index\n");
    stubs.provenance = new Map([["zz-mem", { slug: "zz-mem", indexedRoot }]]);

    for (const input of ["inbox/fresh.md", "memory/inbox/fresh.md", nodePath.join(indexedRoot, "inbox", "fresh.md")]) {
      const out = await read({ source: "fold:zz-mem", path: input });
      expect(out, input).toBe(
        ["fold:zz-mem inbox/fresh.md:1-2 (2 lines)", "1  line one", "2  updated after index"].join("\n"),
      );
    }
    expect(stubs.reads).toEqual([]);
  });

  it("prefers a literal nested memory/ folder over stripping the memory/ prefix", async () => {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const indexedRoot = nodePath.join(tmpBase, "space-nested", "memory");
    fs.mkdirSync(nodePath.join(indexedRoot, "inbox"), { recursive: true });
    fs.mkdirSync(nodePath.join(indexedRoot, "memory", "inbox"), { recursive: true });
    fs.writeFileSync(nodePath.join(indexedRoot, "inbox", "note.md"), "stripped\n");
    fs.writeFileSync(nodePath.join(indexedRoot, "memory", "inbox", "note.md"), "literal\n");
    stubs.provenance = new Map([["zz-mem", { slug: "zz-mem", indexedRoot }]]);

    const out = await read({ source: "fold:zz-mem", path: "memory/inbox/note.md" });
    expect(out).toBe(["fold:zz-mem memory/inbox/note.md:1-1 (1 lines)", "1  literal"].join("\n"));
    expect(stubs.reads).toEqual([]);
  });

  it("reads from disk in the legacy engram/ layout and the oldest root layout", async () => {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");

    // Legacy 0.2.2: <space>/engram/inbox
    const engramRoot = nodePath.join(tmpBase, "legacy-engram", "engram");
    fs.mkdirSync(nodePath.join(engramRoot, "inbox"), { recursive: true });
    fs.writeFileSync(nodePath.join(engramRoot, "inbox", "note.md"), "engram layout\n");
    stubs.provenance = new Map([["zz-mem", { slug: "zz-mem", indexedRoot: engramRoot }]]);
    for (const input of ["inbox/note.md", "engram/inbox/note.md", nodePath.join(engramRoot, "inbox", "note.md")]) {
      expect(await read({ source: "fold:zz-mem", path: input }), input).toBe(
        ["fold:zz-mem inbox/note.md:1-1 (1 lines)", "1  engram layout"].join("\n"),
      );
    }

    // Oldest legacy root: <space>/inbox
    const flatRoot = nodePath.join(tmpBase, "legacy-root");
    fs.mkdirSync(nodePath.join(flatRoot, "inbox"), { recursive: true });
    fs.writeFileSync(nodePath.join(flatRoot, "inbox", "note.md"), "root layout\n");
    stubs.provenance = new Map([["zz-mem", { slug: "zz-mem", indexedRoot: flatRoot }]]);
    for (const input of ["inbox/note.md", nodePath.join(flatRoot, "inbox", "note.md")]) {
      expect(await read({ source: "fold:zz-mem", path: input }), input).toBe(
        ["fold:zz-mem inbox/note.md:1-1 (1 lines)", "1  root layout"].join("\n"),
      );
    }
    expect(stubs.reads).toEqual([]);
  });

  it("accepts absolute paths under either root spelling when a parent dir is symlinked (.openclaw vs .1p)", async () => {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const canonicalHome = nodePath.join(tmpBase, ".1p");
    const aliasHome = nodePath.join(tmpBase, ".openclaw");
    const canonicalRoot = nodePath.join(canonicalHome, "workspaces", "memory-systems", "memories", "zz-mem", "memory");
    const aliasRoot = nodePath.join(aliasHome, "workspaces", "memory-systems", "memories", "zz-mem", "memory");
    fs.mkdirSync(nodePath.join(canonicalRoot, "inbox"), { recursive: true });
    fs.symlinkSync(canonicalHome, aliasHome);
    fs.writeFileSync(nodePath.join(canonicalRoot, "inbox", "spelled.md"), "both spellings work\n");

    // Registered via .openclaw, read via .1p.
    stubs.provenance = new Map([["zz-mem", { slug: "zz-mem", indexedRoot: aliasRoot }]]);
    expect(await read({ source: "fold:zz-mem", path: nodePath.join(canonicalRoot, "inbox", "spelled.md") })).toBe(
      ["fold:zz-mem inbox/spelled.md:1-1 (1 lines)", "1  both spellings work"].join("\n"),
    );

    // Registered via .1p, read via .openclaw.
    stubs.provenance = new Map([["zz-mem", { slug: "zz-mem", indexedRoot: canonicalRoot }]]);
    expect(await read({ source: "fold:zz-mem", path: nodePath.join(aliasRoot, "inbox", "spelled.md") })).toBe(
      ["fold:zz-mem inbox/spelled.md:1-1 (1 lines)", "1  both spellings work"].join("\n"),
    );

    // Sibling outside memory/ is still refused under the other spelling.
    const sibling = nodePath.join(
      aliasHome,
      "workspaces",
      "memory-systems",
      "memories",
      "zz-mem",
      "system",
      "access.json",
    );
    expect(await read({ source: "fold:zz-mem", path: sibling })).toBe(
      `context_search: error | "${sibling}" is not inside "fold:zz-mem". fold:zz-mem paths are relative to ${canonicalRoot}, the folder it indexes (an absolute path inside that folder works too).`,
    );
    expect(stubs.reads).toEqual([]);
  });

  it("tells the caller plainly when a local note was moved or deleted after indexing", async () => {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const indexedRoot = nodePath.join(tmpBase, "div-arc-runtime", "memory");
    fs.mkdirSync(nodePath.join(indexedRoot, "inbox"), { recursive: true });
    stubs.provenance = new Map([["zz-mem", { slug: "zz-mem", indexedRoot }]]);

    const out = await read({
      source: "fold:zz-mem",
      path: "inbox/2026-12-01-router-derived-accounts-s3-traps.md",
    });
    expect(out).toBe(
      `context_search: error | inbox/2026-12-01-router-derived-accounts-s3-traps.md is not in fold:zz-mem. If a search returned it, the note was moved or deleted after it was indexed: search again for its new place. fold:zz-mem paths are relative to ${indexedRoot}, the folder it indexes (an absolute path inside that folder works too).`,
    );
    expect(stubs.reads).toEqual([]);
  });

  it("refuses escaping symlinks, symlinked directories, directories and oversized files", async () => {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const { SEARCH_FILE_MAX_BYTES } = await import("./read-limits.js");
    const indexedRoot = nodePath.join(tmpBase, "hostile", "memory");
    const outside = nodePath.join(tmpBase, "outside");
    fs.mkdirSync(nodePath.join(indexedRoot, "inbox"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(nodePath.join(outside, "secret.md"), "top-secret\n");
    fs.symlinkSync(nodePath.join(outside, "secret.md"), nodePath.join(indexedRoot, "inbox", "link.md"));
    fs.symlinkSync(outside, nodePath.join(indexedRoot, "linked-dir"));
    fs.writeFileSync(nodePath.join(indexedRoot, "inbox", "huge.md"), Buffer.alloc(SEARCH_FILE_MAX_BYTES + 1, "a"));
    stubs.provenance = new Map([["zz-mem", { slug: "zz-mem", indexedRoot }]]);

    for (const hostile of ["inbox/link.md", "linked-dir/secret.md", "inbox"]) {
      const out = await read({ source: "fold:zz-mem", path: hostile });
      expect(out, hostile).toBe(
        `context_search: error | ${hostile} is not in fold:zz-mem. If a search returned it, the note was moved or deleted after it was indexed: search again for its new place. fold:zz-mem paths are relative to ${indexedRoot}, the folder it indexes (an absolute path inside that folder works too).`,
      );
      expect(out).not.toContain("top-secret");
    }

    expect(await read({ source: "fold:zz-mem", path: "inbox/huge.md" })).toBe(
      `context_search: error | fold:zz-mem inbox/huge.md could not be read: it is larger than the ${SEARCH_FILE_MAX_BYTES}-byte read limit.`,
    );
    expect(stubs.reads).toEqual([]);
  });

  it("refuses a binary local file that holds NUL bytes without asking Fold", async () => {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const indexedRoot = nodePath.join(tmpBase, "bin-space", "memory");
    fs.mkdirSync(nodePath.join(indexedRoot, "inbox"), { recursive: true });
    fs.writeFileSync(
      nodePath.join(indexedRoot, "inbox", "blob.bin"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x1b, 0x5b, 0x33, 0x31, 0x6d]),
    );
    stubs.provenance = new Map([["zz-mem", { slug: "zz-mem", indexedRoot }]]);

    expect(await read({ source: "fold:zz-mem", path: "inbox/blob.bin" })).toBe(
      "context_search: error | fold:zz-mem inbox/blob.bin is not a text file, so it was not read. Open it with the read tool instead.",
    );
    expect(await read({ source: "fold:zz-mem", path: "memory/inbox/blob.bin" })).toBe(
      "context_search: error | fold:zz-mem inbox/blob.bin is not a text file, so it was not read. Open it with the read tool instead.",
    );
    expect(stubs.reads).toEqual([]);
  });

  it("falls back to Fold when the root itself is a symlink, without reading its target from disk", async () => {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const outside = nodePath.join(tmpBase, "outside");
    const symlinkedRoot = nodePath.join(tmpBase, "symlinked-root");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(nodePath.join(outside, "secret.md"), "top-secret\n");
    fs.symlinkSync(outside, symlinkedRoot);
    stubs.provenance = new Map([["zz-mem", { slug: "zz-mem", indexedRoot: symlinkedRoot }]]);
    stubs.files.set("project-zz-mem/inbox/from-fold.md", "from fold copy\n");

    expect(await read({ source: "fold:zz-mem", path: "inbox/from-fold.md" })).toBe(
      ["fold:zz-mem inbox/from-fold.md:1-1 (1 lines)", "1  from fold copy"].join("\n"),
    );

    const outSecret = await read({ source: "fold:zz-mem", path: "secret.md" });
    expect(outSecret).toBe(
      `context_search: error | secret.md is not in fold:zz-mem. If a search returned it, the note was moved or deleted after it was indexed: search again for its new place. fold:zz-mem paths are relative to ${symlinkedRoot}, the folder it indexes (an absolute path inside that folder works too).`,
    );
    expect(outSecret).not.toContain("top-secret");
    expect(stubs.reads).toEqual([
      { project: "project-zz-mem", path: "inbox/from-fold.md" },
      { project: "project-zz-mem", path: "secret.md" },
    ]);
  });

  it("keeps the Fold path for a non-Memory-Space local directory source", async () => {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const plainDir = nodePath.join(tmpBase, "plain-dir");
    fs.mkdirSync(plainDir, { recursive: true });
    fs.writeFileSync(nodePath.join(plainDir, "disk-only.md"), "unindexed on disk\n");
    fs.writeFileSync(nodePath.join(plainDir, "indexed.md"), "newer on disk\n");
    vi.stubEnv("WORKSPACE_BASE_PATH", tmpBase);
    vi.stubEnv("FOLD_WORKSPACE_PREFIX", "");
    stubs.extraSources = [foldSource("fold:plain-dir", "plain-dir", { rootPath: plainDir })];
    stubs.allowed = new Set(["fold:plain-dir"]);
    stubs.provenance = new Map();
    stubs.files.set("project-plain-dir/indexed.md", "from fold\n");

    expect(await read({ source: "fold:plain-dir", path: "indexed.md" })).toBe(
      ["fold:plain-dir indexed.md:1-1 (1 lines)", "1  from fold"].join("\n"),
    );
    expect(await read({ source: "fold:plain-dir", path: "disk-only.md" })).toBe(
      `context_search: error | fold:plain-dir has no file disk-only.md. fold:plain-dir paths are relative to ${plainDir}, the folder it indexes (an absolute path inside that folder works too).`,
    );
    expect(stubs.reads).toEqual([
      { project: "project-plain-dir", path: "indexed.md" },
      { project: "project-plain-dir", path: "disk-only.md" },
    ]);
  });
});

describe("a Fold-only row maps straight onto the call", () => {
  it("splits into source, path and lines, and the read succeeds with them", async () => {
    const { candidates } = buildCandidates(
      [
        {
          provider: "fold:player-one",
          path: "planning/models/remote.md:2-3",
          filePath: "planning/models/remote.md",
          snippet: "",
          rank: { title: "Remote catalogue", description: "Hosted remotely." },
        },
      ],
      { foldRoots: new Map(), workspaceRoots: new Map() },
    );
    const call = parseFoldRowId(candidates[0].id);
    expect(call).toEqual({ source: "fold:player-one", unjudgedPath: "planning/models/remote.md", lines: "2-3" });
    // The row's path is unjudged; the read action judges it (`safeFoldPath`).
    expect(await read({ source: call!.source, path: call!.unjudgedPath, lines: call!.lines })).toBe(
      ["fold:player-one planning/models/remote.md:2-3 (40 lines)", " 2  line 2", " 3  line 3"].join("\n"),
    );
  });

  it("is not a row id for anything else", () => {
    expect(parseFoldRowId("/data/workspaces/docs/a.md:1-9")).toBeNull();
    expect(parseFoldRowId("telegram-connect")).toBeNull();
  });
});
