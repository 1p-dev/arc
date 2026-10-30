import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSearchBudget, MAX_SEARCH_LINE_CHARS } from "./pi-tools.search-match.js";
import { createRegexLineMatcher, MAX_CONCURRENT_REGEX_SEARCHES } from "./pi-tools.search-regex.js";
import { createSandboxedSearchTool, MAX_SEARCH_QUERY_CHARS } from "./pi-tools.search.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";
import { createHostSandboxFsBridge } from "./test-helpers/host-sandbox-fs-bridge.js";

type SearchHit = { path: string; line: number; text: string; match: "name" | "content" };
type SearchResult = {
  ok: boolean;
  error?: string;
  matchedAs?: "literal" | "regex";
  hits?: SearchHit[];
  filesScanned?: number;
  truncated?: boolean;
  timedOut?: boolean;
  longLinesClipped?: number;
  note?: string;
};
type ToolSeams = { deadlineMs?: number; now?: () => number; bridge?: SandboxFsBridge };

function parseResult(result: AgentToolResult<unknown>): SearchResult {
  const block = result.content[0] as { text?: string } | undefined;
  return JSON.parse(block?.text ?? "{}") as SearchResult;
}

/** The pattern the sandbox audit froze the gateway with (2026-10-19). */
const BACKTRACKING_PATTERN = String.raw`(\w+\s?)*$`;

/**
 * The audit's probe workspace (`ws-redos`): a jailed agent's ordinary files,
 * whose prose lines are what the pattern backtracks on, plus one hostile line
 * of about 200 KB, under the 512 KB file cap.
 */
const PROBE_WORKSPACE: Record<string, string> = {
  "AGENTS.md": [
    "# AGENTS.md",
    "",
    "<!-- This file is yours. Anything you put here is loaded into your prompt every turn. -->",
    "<!-- Use it for personal notes, custom rules, or overrides. Keep it lean -- every line costs tokens. -->",
    "<!-- Core operational instructions are in the force-loaded nano-* skills. -->",
    "",
  ].join("\n"),
  "FAQ.md": [
    "# Sandboxed agents",
    "",
    "This page explains the sandboxing half of [Vault and sandboxing](https://docs.1p.dev/parts/vault/).",
    "",
    "A sandboxed agent is a customer-facing agent under Linux-level isolation with a fixed, tiny tool list.",
    "",
    "## Three unrelated things called sandbox",
    "",
  ].join("\n"),
  "ROLE.md": [
    "# General",
    "",
    "Generalist agent. Handles tasks that don't fit a specialist domain -- admin work, miscellaneous requests.",
    "",
    "- **Domain:** general",
    "- **Be specific.** Name files, commands, dependencies. Vague work produces vague results.",
    "",
  ].join("\n"),
  "skills/support/SKILL.md": [
    "---",
    "name: agent-memory",
    "description: Detailed reference for unusual save-side filing questions and skill-note maintenance.",
    "---",
    "",
  ].join("\n"),
  "KNOWLEDGE/transcript.md": `${"the customer asked about refunds and delivery ".repeat(4500)}.\n`,
};

function writeWorkspace(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
}

function writeManyMatchingLines(root: string): void {
  const lines = Array.from({ length: 150 }, (_, i) => `match ${i}`);
  fs.writeFileSync(path.join(root, "many.txt"), `${lines.join("\n")}\n`);
}

const byPathAndLine = (a: SearchHit, b: SearchHit) => a.path.localeCompare(b.path) || a.line - b.line;

describe("sandbox_search", () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-search-root-"));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-search-outside-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  /** A jailed agent's tool, and every public-link turn's: the factory's default. */
  const jailedTool = (seams: ToolSeams = {}) =>
    createSandboxedSearchTool({ root, bridge: createHostSandboxFsBridge(root), ...seams });
  /** The tool an unjailed agent's own chat is built with. */
  const unjailedTool = (seams: ToolSeams = {}) =>
    createSandboxedSearchTool({ root, bridge: createHostSandboxFsBridge(root), allowRegex: true, ...seams });

  it("finds content matches with line numbers and name matches", async () => {
    fs.writeFileSync(path.join(root, "notes.txt"), "first line\nthe SECRET is here\nthird line\n");
    fs.mkdirSync(path.join(root, "docs"));
    fs.writeFileSync(path.join(root, "docs", "secret-plan.md"), "nothing relevant\n");

    const result = parseResult(await jailedTool().execute("t", { query: "secret" }));
    expect(result.ok).toBe(true);
    const byPath = (p: string) => result.hits!.filter((h) => h.path === p);

    // content hit (case-insensitive) with the right line number
    const contentHit = byPath("notes.txt").find((h) => h.match === "content");
    expect(contentHit).toBeTruthy();
    expect(contentHit!.line).toBe(2);
    expect(contentHit!.text).toContain("SECRET");

    // recursive filename hit
    const nameHit = byPath("docs/secret-plan.md").find((h) => h.match === "name");
    expect(nameHit).toBeTruthy();
  });

  it("skips binary files for content matching", async () => {
    fs.writeFileSync(path.join(root, "blob.bin"), Buffer.from([0x68, 0x69, 0x00, 0x68, 0x69])); // "hi\0hi"
    const result = parseResult(await jailedTool().execute("t", { query: "hi" }));
    expect(result.ok).toBe(true);
    // no content hit from the binary file (NUL-sniffed out); a name hit is fine but there is none here
    expect(result.hits!.some((h) => h.path === "blob.bin" && h.match === "content")).toBe(false);
  });

  it("does not enumerate files via a symlink that escapes the workspace", async () => {
    fs.writeFileSync(path.join(outside, "leak.txt"), "TOPSECRET host data\n");
    // a symlink inside the workspace pointing at the outside dir
    fs.symlinkSync(outside, path.join(root, "escape"), "dir");
    fs.writeFileSync(path.join(root, "inside.txt"), "TOPSECRET workspace copy\n");

    const result = parseResult(await jailedTool().execute("t", { query: "TOPSECRET" }));
    expect(result.ok).toBe(true);
    // the in-workspace file is found; nothing under the escaping symlink is
    expect(result.hits!.some((h) => h.path === "inside.txt")).toBe(true);
    expect(result.hits!.every((h) => !h.path.startsWith("escape"))).toBe(true);
  });

  it("rejects a sub-path that escapes the workspace", async () => {
    const result = parseResult(await jailedTool().execute("t", { query: "x", path: "../.." }));
    expect(result.ok).toBe(false);
    expect(result.error).toBe("path_escapes_workspace");
  });

  it("respects the hit limit and reports truncation", async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `match ${i}`).join("\n");
    fs.writeFileSync(path.join(root, "many.txt"), `${lines}\n`);
    const result = parseResult(await jailedTool().execute("t", { query: "match", limit: 5 }));
    expect(result.ok).toBe(true);
    expect(result.hits!.length).toBe(5);
    expect(result.truncated).toBe(true);
  });

  describe("a jailed agent and a public-link turn match literal text only", () => {
    it("answers the audit's backtracking pattern as literal text in well under a second, beside a hostile long line", async () => {
      writeWorkspace(root, PROBE_WORKSPACE);
      const startedAt = performance.now();
      const result = parseResult(await jailedTool().execute("t", { query: BACKTRACKING_PATTERN, regex: true }));
      const elapsedMs = performance.now() - startedAt;

      expect(elapsedMs).toBeLessThan(1000);
      expect(result.ok).toBe(true);
      expect(result.matchedAs).toBe("literal");
      expect(result.hits).toEqual([]);
      expect(result.filesScanned).toBe(Object.keys(PROBE_WORKSPACE).length);
      expect(result.note).toContain("Regular expressions are not available here");
    });

    it("says so in its description and in the regex parameter it is offered", () => {
      const tool = jailedTool();
      expect(tool.description).toContain("regular expressions are not available here");
      const schema = tool.parameters as { properties: { regex: { description: string } } };
      expect(schema.properties.regex.description).toMatch(/^Not available here/);
    });

    const BENIGN_QUERIES: Array<[string, Array<Pick<SearchHit, "path" | "line" | "match">>]> = [
      [
        "SANDBOX",
        [
          { path: "FAQ.md", line: 1, match: "content" },
          { path: "FAQ.md", line: 3, match: "content" },
          { path: "FAQ.md", line: 5, match: "content" },
          { path: "FAQ.md", line: 7, match: "content" },
        ],
      ],
      [
        "agents.md",
        [
          { path: "AGENTS.md", line: 0, match: "name" },
          { path: "AGENTS.md", line: 1, match: "content" },
        ],
      ],
      ["be specific.", [{ path: "ROLE.md", line: 6, match: "content" }]],
      ["support/", [{ path: "skills/support/SKILL.md", line: 0, match: "name" }]],
    ];

    it.each(BENIGN_QUERIES)(
      "still finds what a plain search for %j found, with or without regex: true",
      async (query, expected) => {
        writeWorkspace(root, PROBE_WORKSPACE);
        for (const args of [{ query }, { query, regex: true }]) {
          const result = parseResult(await jailedTool().execute("t", args));
          expect(result.ok).toBe(true);
          const found = result
            .hits!.toSorted(byPathAndLine)
            .map(({ path: p, line, match }) => ({ path: p, line, match }));
          expect(found).toEqual(expected);
        }
      },
    );
  });

  describe("every search is capped, jailed or not", () => {
    const TOOLS = [
      ["jailed", (seams?: ToolSeams) => jailedTool(seams)],
      ["unjailed", (seams?: ToolSeams) => unjailedTool(seams)],
    ] as const;

    it.each(TOOLS)("a %s search refuses a query longer than the cap", async (_kind, makeTool) => {
      fs.writeFileSync(path.join(root, "notes.txt"), "anything\n");
      const query = "a".repeat(MAX_SEARCH_QUERY_CHARS + 1);
      const result = parseResult(await makeTool().execute("t", { query, regex: true }));
      expect(result.ok).toBe(false);
      expect(result.error).toBe("query_too_long");
    });

    it.each(TOOLS)("a %s search matches a long line only in its first part", async (_kind, makeTool) => {
      const longLine = `NEEDLE-NEAR ${"x".repeat(MAX_SEARCH_LINE_CHARS)} NEEDLE-FAR`;
      fs.writeFileSync(path.join(root, "minified.js"), `${longLine}\n`);

      const near = parseResult(await makeTool().execute("t", { query: "needle-near" }));
      expect(near.hits!.map((h) => h.line)).toEqual([1]);
      expect(near.longLinesClipped).toBe(1);

      const far = parseResult(await makeTool().execute("t", { query: "needle-far", regex: true }));
      expect(far.ok).toBe(true);
      expect(far.hits).toEqual([]);
      expect(far.note).toContain(`first ${MAX_SEARCH_LINE_CHARS} characters`);
    });

    it.each(TOOLS)("a %s literal search checks its deadline between the lines of one file", async (_kind, makeTool) => {
      writeManyMatchingLines(root);
      // The clock passes the 10 s deadline after 40 reads, part way through the file.
      let reads = 0;
      const now = () => (++reads > 40 ? 10_001 : 0);

      const tool = makeTool({ deadlineMs: 10_000, now });
      const result = parseResult(await tool.execute("t", { query: "match", limit: 200 }));
      expect(result.ok).toBe(true);
      expect(result.timedOut).toBe(true);
      expect(result.truncated).toBe(true);
      expect(result.hits!.length).toBeGreaterThan(0);
      expect(result.hits!.length).toBeLessThan(150);
      expect(result.note).toContain("stopped at its 10 s limit");
    });

    it.each(TOOLS)("a %s literal search honours a cancel between the lines of one file", async (_kind, makeTool) => {
      writeManyMatchingLines(root);
      const controller = new AbortController();
      // The clock is read once per line, so it can cancel part way through the file.
      let reads = 0;
      const now = () => {
        if (++reads === 40) {
          controller.abort();
        }
        return 0;
      };

      const tool = makeTool({ now });
      const result = parseResult(await tool.execute("t", { query: "match", limit: 200 }, controller.signal));
      expect(result.hits!.length).toBeGreaterThan(0);
      expect(result.hits!.length).toBeLessThan(150);
      expect(result.timedOut).toBeUndefined();
    });

    it.each(TOOLS)(
      "a %s search stops at its deadline while a bridge read hangs, even one that ignores its signal",
      async (_kind, makeTool) => {
        fs.writeFileSync(path.join(root, "a.txt"), "needle\n");
        fs.writeFileSync(path.join(root, "b.txt"), "needle\n");
        const host = createHostSandboxFsBridge(root);
        const bridge: SandboxFsBridge = {
          ...host,
          readFile: (args) => (args.filePath === "b.txt" ? new Promise<Buffer>(() => {}) : host.readFile(args)),
        };

        const startedAt = performance.now();
        const result = parseResult(await makeTool({ bridge, deadlineMs: 300 }).execute("t", { query: "needle" }));
        expect(performance.now() - startedAt).toBeLessThan(3_000);
        expect(result.ok).toBe(true);
        expect(result.timedOut).toBe(true);
      },
      10_000,
    );

    it.each(TOOLS)(
      "a %s search stops at its deadline while the bridge's listing hangs",
      async (_kind, makeTool) => {
        const bridge: SandboxFsBridge = {
          ...createHostSandboxFsBridge(root),
          listFiles: () => new Promise<string[]>(() => {}),
        };

        const result = parseResult(await makeTool({ bridge, deadlineMs: 300 }).execute("t", { query: "needle" }));
        expect(result.ok).toBe(true);
        expect(result.timedOut).toBe(true);
        expect(result.hits).toEqual([]);
        expect(result.filesScanned).toBe(0);
      },
      10_000,
    );

    // The deadline's timer and the budget's `now` are different clocks, so the
    // timer can fire a moment before `now` reaches the deadline (1 in 300
    // searches idle, 4 in 300 under load). A clock that never moves makes that
    // moment last: only the deadline firing can spend the budget here.
    it.each(TOOLS)(
      "a %s search whose deadline fires before its clock reaches it still reports a timeout, not a failure",
      async (_kind, makeTool) => {
        fs.writeFileSync(path.join(root, "a.txt"), "needle\n");
        const frozen = () => 1_000;
        const hangingListing: SandboxFsBridge = {
          ...createHostSandboxFsBridge(root),
          listFiles: () => new Promise<string[]>(() => {}),
        };
        const listed = parseResult(
          await makeTool({ bridge: hangingListing, deadlineMs: 50, now: frozen }).execute("t", { query: "needle" }),
        );
        expect(listed).toMatchObject({ ok: true, timedOut: true, hits: [], filesScanned: 0 });

        const host = createHostSandboxFsBridge(root);
        const hangingRead: SandboxFsBridge = { ...host, readFile: () => new Promise<Buffer>(() => {}) };
        const read = parseResult(
          await makeTool({ bridge: hangingRead, deadlineMs: 50, now: frozen }).execute("t", { query: "needle" }),
        );
        expect(read).toMatchObject({ ok: true, timedOut: true });
      },
      10_000,
    );
  });

  it("spends the budget when its own deadline fires, whatever its clock reads", async () => {
    const budget = createSearchBudget({ timeoutMs: 20, now: () => 1_000 });
    await expect(budget.within(() => new Promise<never>(() => {}))).rejects.toThrow("sandbox_search timed out");
    expect(budget.spent()).toBe(true);
    expect(budget.remainingMs()).toBeLessThanOrEqual(0);
  });

  describe("an unjailed agent keeps regex, run off the gateway's thread", () => {
    it("finds case-insensitive regex matches", async () => {
      fs.writeFileSync(path.join(root, "log.txt"), "error code 4041\nok\nERROR code 5002\n");
      const result = parseResult(await unjailedTool().execute("t", { query: "error code \\d+", regex: true }));
      expect(result.ok).toBe(true);
      expect(result.matchedAs).toBe("regex");
      const contentHits = result.hits!.filter((h) => h.match === "content" && h.path === "log.txt");
      expect(contentHits.map((h) => h.line)).toEqual([1, 3]);
    });

    it("matches literal text, and says why, while every regex place on the instance is held", async () => {
      fs.writeFileSync(path.join(root, "log.txt"), "error code \\d+ as written\nerror code 42\n");
      const budget = createSearchBudget({ timeoutMs: 10_000, now: Date.now });
      const holders = Array.from({ length: MAX_CONCURRENT_REGEX_SEARCHES }, () =>
        createRegexLineMatcher("held", budget),
      );
      try {
        const busy = parseResult(await unjailedTool().execute("t", { query: "error code \\d+", regex: true }));
        expect(busy.ok).toBe(true);
        expect(busy.matchedAs).toBe("literal");
        expect(busy.note).toContain("busy");
        expect(busy.hits!.map((h) => h.line)).toEqual([1]);
      } finally {
        await Promise.all(holders.map((holder) => (holder.ok ? holder.matcher.close() : undefined)));
      }

      const free = parseResult(await unjailedTool().execute("t", { query: "error code \\d+", regex: true }));
      expect(free.matchedAs).toBe("regex");
      expect(free.hits!.map((h) => h.line)).toEqual([2]);
    });

    it("returns an error for an invalid regex", async () => {
      const result = parseResult(await unjailedTool().execute("t", { query: "(unclosed", regex: true }));
      expect(result.ok).toBe(false);
      expect(result.error).toBe("invalid_regex");
    });

    it("stops the audit's backtracking pattern at its deadline, keeps the gateway's thread free, and ends the worker", async () => {
      writeWorkspace(root, PROBE_WORKSPACE);
      const terminate = vi.spyOn(Worker.prototype, "terminate");
      let longestGapMs = 0;
      let lastTick = performance.now();
      const heartbeat = setInterval(() => {
        const tick = performance.now();
        longestGapMs = Math.max(longestGapMs, tick - lastTick);
        lastTick = tick;
      }, 10);

      const startedAt = performance.now();
      try {
        const tool = unjailedTool({ deadlineMs: 300 });
        const result = parseResult(await tool.execute("t", { query: BACKTRACKING_PATTERN, regex: true }));
        const elapsedMs = performance.now() - startedAt;

        expect(result.ok).toBe(true);
        expect(result.matchedAs).toBe("regex");
        expect(result.timedOut).toBe(true);
        expect(result.note).toContain("simpler pattern");
        expect(elapsedMs).toBeLessThan(3000);
        expect(longestGapMs).toBeLessThan(250);
        expect(terminate).toHaveBeenCalled();
      } finally {
        clearInterval(heartbeat);
      }
    });
  });
});
