import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSandboxedReadTool } from "../pi-tools.read.js";
import { createHostWorkspaceReadTool } from "../pi-tools.read.js";
import { createSandboxedSearchTool } from "../pi-tools.search.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { createSuggestionRecordTool } from "../tools/suggestion-record.js";
import { hideWriteOnlyWorkspaceFiles } from "./write-only-files.js";

/**
 * A jailed agent cannot read its own notebook back, by any route it has.
 *
 * Driven through the REAL tool objects (`read`, `sandbox_search`,
 * `suggestion_record`) over a real fs bridge, because the defect this closes
 * was precisely that the tools did not honour what the prompt builder had
 * decided: a guard proved against a stand-in for the bridge would have proved
 * nothing about the thing that was leaking.
 *
 * The control the whole file rests on: revert `hideWriteOnlyWorkspaceFiles` to
 * the identity function and every `it` below that names a jailed read fails,
 * while the unjailed reader at the bottom keeps passing: the pin that the fix
 * did not buy its refusal by breaking the owner's side.
 */

const SECRET = "the customer said the refund policy is ninety days";

type SearchResult = {
  ok: boolean;
  hits?: Array<{ path: string; line: number; text: string; match: "name" | "content" }>;
  filesScanned?: number;
};

function parseJson(result: AgentToolResult<unknown>): SearchResult {
  const block = result.content[0] as { text?: string } | undefined;
  return JSON.parse(block?.text ?? "{}") as SearchResult;
}

function renderResult(result: AgentToolResult<unknown>): string {
  return result.content.map((block) => (block as { text?: string }).text ?? "").join("\n");
}

describe("a jailed agent's write-only workspace files", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-write-only-"));
    fs.mkdirSync(path.join(root, "KNOWLEDGE"));
    fs.writeFileSync(path.join(root, "SUGGESTIONS.md"), `# Suggestions for review\n\n${SECRET}\n`, "utf8");
    fs.writeFileSync(path.join(root, "KNOWLEDGE", "policy.md"), `${SECRET}\n`, "utf8");
    fs.writeFileSync(path.join(root, "AGENTS.md"), "you are a support agent\n", "utf8");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const jailedBridge = () => hideWriteOnlyWorkspaceFiles(createHostSandboxFsBridge(root));
  const readTool = () => createSandboxedReadTool({ root, bridge: jailedBridge() });
  const searchTool = () => createSandboxedSearchTool({ root, bridge: jailedBridge() });

  describe("read", () => {
    /**
     * Every spelling that names the same bytes. The last two are the ones a
     * string-comparison guard misses: a traversal that normalises back into the
     * workspace, and the case a case-insensitive mount would open anyway.
     */
    const SPELLINGS = [
      "SUGGESTIONS.md",
      "./SUGGESTIONS.md",
      "KNOWLEDGE/../SUGGESTIONS.md",
      "a/b/../../SUGGESTIONS.md",
      "suggestions.md",
    ];

    const readIt = async (spelling: string): Promise<string> => {
      try {
        return renderResult(await readTool().execute("call", { path: spelling }, undefined, undefined));
      } catch (error) {
        return `THREW: ${(error as Error).message}`;
      }
    };

    for (const spelling of SPELLINGS) {
      it(`refuses \`${spelling}\` the way a missing file is refused`, async () => {
        const answer = await readIt(spelling);
        expect(answer).not.toContain(SECRET);
        expect(answer).not.toContain("refund policy");
        // `read`'s own access op turns a null stat into ENOENT, so the tool
        // answers exactly as it does for a name that was never written.
        expect(answer).toMatch(/THREW: Sandbox FS error \(ENOENT\)/);
      });
    }

    it("still reads the owner-maintained knowledge beside it", async () => {
      expect(await readIt("KNOWLEDGE/policy.md")).toContain(SECRET);
    });

    it("answers a missing file and the notebook identically", async () => {
      const missing = await readIt("NO-SUCH-FILE.md");
      const hidden = await readIt("SUGGESTIONS.md");
      // Same answer, down to the wording, so nothing in the refusal says
      // "there is something here you may not see".
      expect(hidden.replace(/SUGGESTIONS\.md/g, "X")).toBe(missing.replace(/NO-SUCH-FILE\.md/g, "X"));
    });
  });

  describe("sandbox_search", () => {
    it("returns no hit inside the notebook, while finding the same words elsewhere", async () => {
      const result = parseJson(await searchTool().execute("call", { query: "refund policy" }, undefined));
      expect(result.ok).toBe(true);
      const paths = (result.hits ?? []).map((hit) => hit.path);
      expect(paths).toContain("KNOWLEDGE/policy.md");
      expect(paths).not.toContain("SUGGESTIONS.md");
      for (const hit of result.hits ?? []) {
        expect(hit.path).not.toMatch(/suggestions\.md/i);
      }
    });

    it("does not surface the notebook as a filename hit", async () => {
      const result = parseJson(await searchTool().execute("call", { query: "suggestions" }, undefined));
      expect(result.ok).toBe(true);
      expect((result.hits ?? []).some((hit) => hit.match === "name" && /suggestions\.md/i.test(hit.path))).toBe(false);
    });

    it("does not count the notebook among the files it scanned", async () => {
      const result = parseJson(await searchTool().execute("call", { query: "zzz-no-such-token" }, undefined));
      expect(result.ok).toBe(true);
      // AGENTS.md and KNOWLEDGE/policy.md, and nothing else: a listing that
      // still carried the name would show three.
      expect(result.filesScanned).toBe(2);
    });
  });

  describe("the bridge itself", () => {
    it("reports the notebook as absent and refuses to read or overwrite it", async () => {
      const bridge = jailedBridge();
      await expect(bridge.stat({ filePath: "SUGGESTIONS.md", cwd: root })).resolves.toBeNull();
      await expect(bridge.readFile({ filePath: "SUGGESTIONS.md", cwd: root })).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(bridge.writeFile({ filePath: "./SUGGESTIONS.md", cwd: root, data: "wiped" })).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(bridge.remove({ filePath: "SUGGESTIONS.md", cwd: root })).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(bridge.rename({ from: "SUGGESTIONS.md", to: "readable.md", cwd: root })).rejects.toMatchObject({
        code: "ENOENT",
      });
      // The refusals are refusals, not deletions.
      expect(fs.readFileSync(path.join(root, "SUGGESTIONS.md"), "utf8")).toContain(SECRET);
    });

    it("refuses the notebook through a link that names it otherwise", async () => {
      fs.symlinkSync("SUGGESTIONS.md", path.join(root, "notes.md"));
      const bridge = jailedBridge();

      await expect(bridge.readFile({ filePath: "notes.md", cwd: root })).rejects.toMatchObject({ code: "ENOENT" });
      await expect(bridge.stat({ filePath: "notes.md", cwd: root })).resolves.toBeNull();
    });

    it("passes an out-of-workspace path through to the bridge's own refusal", async () => {
      const bridge = jailedBridge();
      await expect(bridge.readFile({ filePath: "../escape.md", cwd: root })).rejects.toThrow();
    });

    it("keeps `listFiles` and `readFileRange` optional exactly as the backend had them", () => {
      const withRange = hideWriteOnlyWorkspaceFiles({
        ...createHostSandboxFsBridge(root),
        readFileRange: async () => Buffer.alloc(0),
      });
      expect(withRange).toHaveProperty("readFileRange", expect.any(Function));
      const withoutList = { ...createHostSandboxFsBridge(root) };
      delete withoutList.listFiles;
      expect(hideWriteOnlyWorkspaceFiles(withoutList)).not.toHaveProperty("listFiles");
      expect(hideWriteOnlyWorkspaceFiles(withoutList)).not.toHaveProperty("readFileRange");
    });
  });

  describe("what must NOT change", () => {
    it("keeps a left-over notebook hidden, and suggestion_record no longer writes it", async () => {
      // Suggestions are rows since 2026-10-20 (agents/sandbox/suggestions/
      // store.ts). A copy an older build left behind is not appended to, and
      // the bridge goes on hiding it until it is gone.
      const before = fs.readFileSync(path.join(root, "SUGGESTIONS.md"), "utf8");
      const tool = createSuggestionRecordTool("jailbot", "agent:jailbot:main");
      const response = await tool.execute("call", {
        topic: "missing_tool",
        kind: "request",
        observation: "Customers keep asking to reschedule and I have no tool for it.",
      });
      expect(JSON.parse((response.content[0] as { text: string }).text)).toMatchObject({ ok: true });
      expect(fs.readFileSync(path.join(root, "SUGGESTIONS.md"), "utf8")).toBe(before);
      const bridge = hideWriteOnlyWorkspaceFiles(createHostSandboxFsBridge(root));
      expect(await bridge.stat({ filePath: "SUGGESTIONS.md", cwd: root })).toBeNull();
    });

    it("leaves an unjailed agent's own read tool reading the file", async () => {
      // A `local` agent has no sandbox context and therefore no bridge at all:
      // its `read` is the host workspace one, and this is the pin that the
      // refusal was not bought by breaking the owner's side.
      const result = await createHostWorkspaceReadTool(root, { workspaceOnly: true }).execute(
        "call",
        { path: "SUGGESTIONS.md" },
        undefined,
        undefined,
      );
      expect(renderResult(result)).toContain(SECRET);
    });
  });
});
