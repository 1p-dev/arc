import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadSandboxKnowledge } from "../../easyclaw/src/agents/sandbox/knowledge.js";

/**
 * CHUNK 13 PIN -- the sandboxed-agent KNOWLEDGE/ loader, which had no test.
 *
 * It runs on EVERY prompt build for a sandboxed agent, and everything it
 * decides is invisible when wrong: which files are in, what order they arrive
 * in, and where the 64KB soft cap cuts. A cap that silently drops the file the
 * agent needed looks exactly like an agent that does not know its own subject.
 */

let workspace = "";

async function knowledge(files: Record<string, string>) {
  const dir = path.join(workspace, "KNOWLEDGE");
  await fs.mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), body);
  }
}

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-knowledge-"));
});

afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

describe("the sandbox KNOWLEDGE loader", () => {
  it("returns null when there is no KNOWLEDGE directory at all", async () => {
    expect(await loadSandboxKnowledge(workspace)).toBeNull();
  });

  it("returns null for an empty directory and for one with no markdown", async () => {
    await knowledge({});
    expect(await loadSandboxKnowledge(workspace)).toBeNull();
    await knowledge({ "notes.txt": "ignored", "data.json": "{}" });
    expect(await loadSandboxKnowledge(workspace)).toBeNull();
  });

  it("includes only .md files, lexicographically", async () => {
    // Order is the contract: the prompt is cache-sensitive, so a directory
    // read order that varies by filesystem would move the section on every
    // boot and cost a cache hit each time.
    await knowledge({
      "beta.md": "B",
      "alpha.md": "A",
      "gamma.md": "G",
      "zeta.txt": "not markdown",
    });
    const result = await loadSandboxKnowledge(workspace);
    expect(result?.files).toEqual(["alpha.md", "beta.md", "gamma.md"]);
    expect(result?.truncated).toBe(false);
  });

  it("frames each file with its name so the agent can cite it", async () => {
    await knowledge({ "refund-policy.md": "  Refunds take 14 days.  " });
    const result = await loadSandboxKnowledge(workspace);
    expect(result?.content).toContain("### refund-policy.md");
    // Body is trimmed, and the citation instruction rides with it.
    expect(result?.content).toContain("Refunds take 14 days.");
    expect(result?.content).toContain("per refund-policy.md");
  });

  it("separates sections so two topics cannot read as one", async () => {
    await knowledge({ "a.md": "first", "b.md": "second" });
    const result = await loadSandboxKnowledge(workspace);
    expect(result?.content).toContain("---");
    expect(result!.content.indexOf("### a.md")).toBeLessThan(
      result!.content.indexOf("### b.md"),
    );
  });

  it("stops at the soft cap and says it truncated", async () => {
    // The cap is a BREAK, not a skip: once a file would cross it, nothing
    // after it is considered either, so the order above decides what survives.
    await knowledge({
      "a-small.md": "x".repeat(1000),
      "b-huge.md": "y".repeat(70 * 1024),
      "c-small.md": "z".repeat(10),
    });
    const result = await loadSandboxKnowledge(workspace);
    expect(result?.files).toEqual(["a-small.md"]);
    expect(result?.truncated).toBe(true);
    expect(result?.content).not.toContain("c-small.md");
  });

  it("returns null when the very first file already exceeds the cap", async () => {
    // Nothing was included, so there is no section to return -- and null is
    // what the caller checks. Returning an empty frame would put a "## Knowledge"
    // heading with no knowledge under it into the prompt.
    await knowledge({ "huge.md": "y".repeat(70 * 1024) });
    expect(await loadSandboxKnowledge(workspace)).toBeNull();
  });

  it("skips a file it cannot read and keeps going", async () => {
    // A directory named like a topic file: readFile throws EISDIR, and the
    // loader must not lose the rest of the knowledge base over it.
    await knowledge({ "a.md": "kept" });
    await fs.mkdir(path.join(workspace, "KNOWLEDGE", "b.md"));
    await fs.writeFile(path.join(workspace, "KNOWLEDGE", "c.md"), "also kept");
    const result = await loadSandboxKnowledge(workspace);
    expect(result?.files).toEqual(["a.md", "c.md"]);
  });
});
