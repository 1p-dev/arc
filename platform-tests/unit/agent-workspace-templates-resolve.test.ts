import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapAgentWorkspace,
  cleanPassthroughWorkspace,
  seedMainAgentWorkspace,
} from "../../runtime/src/agents/registry/agent-workspace-bootstrap.js";

/**
 * THE GUARD FOR MOVING `agent-workspace-bootstrap.ts` INTO THE RUNTIME.
 *
 * ORIGINALLY the guard for moving `agent-workspace-bootstrap.ts` into the
 * runtime: the module found its content with
 * `path.resolve(dirname(import.meta.url), "..", "workspace-templates")`, a
 * directory relative to its own file, which landed on
 * `plugin/workspace-templates` from both `plugin/src/` and the bundled
 * `plugin/dist/` -- which is why nobody had to think about it, and why moving
 * the module would have thrown ENOENT on every role's first template read and
 * broken agent PROVISIONING silently.
 *
 * That is now RESOLVED rather than hypothetical. Coordinator ruling B2 made the
 * templates gateway assets under `runtime/assets/workspace-templates/`, copied
 * into `dist/` by both build lines, behind one canon fact
 * (`runtime/src/canon/workspace-template-assets.ts`) that the plugin reaches
 * through the `player-one-workspace-templates` seam. So these cases now pin the
 * OUTCOME of that move: whatever the resolver answers, the bytes an agent is
 * provisioned with are still the bytes in the repository.
 *
 * `agent-workspace-born-configured.test.ts` covers the marker and the seed-once
 * rule. It does NOT read a single template file: its assertions are about
 * `.1p/workspace-state.json` and prompt config, both of which are written
 * before any template is loaded. This file is the missing half -- what the
 * templates ARE and that they are found -- and it is deliberately written as a
 * pin against the plugin implementation so it travels with the move.
 */

/** The templates as they sit in the repository, read independently of the
 *  module under test so the two can be compared rather than assumed equal. */
// Repointed by coordinator ruling B2 (2026-08-29): the templates are runtime
// ASSETS now (`runtime/assets/workspace-templates/`, copied into `dist/` by
// both build lines), located by the canon fact
// `runtime/src/canon/workspace-template-assets.ts`. This constant is the
// deliberate hand-repoint the original version of this file predicted would be
// needed -- it is the one assertion here that names a directory directly, and
// it is still read independently of the module under test so the two can be
// compared rather than assumed equal.
const TEMPLATES_ROOT = path.resolve(
  process.cwd(),
  "..",
  "runtime",
  "assets",
  "workspace-templates",
);
function readTemplate(role: string, filename: string): string {
  return fs.readFileSync(path.join(TEMPLATES_ROOT, role, filename), "utf-8");
}

let tmpDir: string;
let workspace: string;
let agentDir: string;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-templates-"));
  workspace = path.join(tmpDir, "workspace");
  agentDir = path.join(tmpDir, "agent");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = path.join(tmpDir, "state");
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("the workspace templates are found and are what they are", () => {
  it("a worker bootstrap writes real template content, not an empty file", async () => {
    // The assertion that fails on a move: the content has to have come off
    // disk. An ENOENT would throw out of here; an empty or placeholder file
    // would pass a mere "the file exists" check.
    const result = await bootstrapAgentWorkspace({
      workspace,
      agentDir,
      name: "Ada",
      domain: "research",
      description: "a research specialist",
      role: "worker",
    });

    expect(result.filesWritten.length).toBeGreaterThan(0);
    const agents = fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8");
    // BYTE-IDENTICAL to the template on disk. This is the assertion a move
    // breaks and the reason it is stronger than a length or a substring: it
    // says WHICH directory the content came from.
    expect(agents).toBe(readTemplate("worker", "AGENTS.md"));
    expect(agents.length).toBeGreaterThan(200);
    // Recorded, not assumed: the worker templates carry no {{token}} today, so
    // the header's interpolation support is currently exercised by nothing.
    // If a token appears, it must have been substituted.
    expect(agents).not.toMatch(/\{\{\s*\w+\s*\}\}/);
  });

  it("a coordinator bootstrap loads the coordinator template set, not the worker one", async () => {
    const result = await bootstrapAgentWorkspace({
      workspace,
      agentDir,
      name: "Coord",
      domain: "orchestration",
      description: "the orchestration machine",
      role: "coordinator",
    });
    expect(result.filesWritten.length).toBeGreaterThan(0);
    const agents = fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8");
    expect(agents).toBe(readTemplate("coordinator", "AGENTS.md"));
    // The coordinator set is NOT the worker set -- a resolver that fell back to
    // one directory for every role would pass every other assertion here.
    expect(agents).not.toBe(readTemplate("worker", "AGENTS.md"));
  });

  it("seeding the main workspace loads the main template set", async () => {
    const written = await seedMainAgentWorkspace(workspace);
    expect(written.length).toBeGreaterThan(0);
    const agents = fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8");
    expect(agents).toBe(readTemplate("main", "AGENTS.md"));
    // RECORDED, not asserted as a difference: `main/AGENTS.md` and
    // `worker/AGENTS.md` are byte-identical today, so this case cannot tell the
    // two directories apart. The coordinator case above is the one that proves
    // the role actually selects a directory.
    expect(agents).toBe(readTemplate("worker", "AGENTS.md"));
    expect(fs.existsSync(path.join(workspace, "AUDIO.md"))).toBe(true);
  });

  it("is seed-once: a second bootstrap over the same workspace writes nothing", async () => {
    const params = {
      workspace,
      agentDir,
      name: "Ada",
      domain: "research",
      description: "a research specialist",
      role: "worker" as const,
    };
    const first = await bootstrapAgentWorkspace(params);
    expect(first.filesWritten.length).toBeGreaterThan(0);
    const before = fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8");

    const second = await bootstrapAgentWorkspace(params);
    expect(second.filesWritten).toEqual([]);
    expect(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8")).toBe(before);
  });

  it("passthrough gets no workspace files, and cleaning one removes what is there", async () => {
    const seeded = await seedMainAgentWorkspace(workspace);
    expect(seeded.length).toBeGreaterThan(0);
    const removed = await cleanPassthroughWorkspace(workspace);
    expect(removed.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(workspace, "AGENTS.md"))).toBe(false);
  });

  it("CONTROL: the template directory is real and holds the three role sets", () => {
    // Without this the cases above could pass on a build where every template
    // read was silently short-circuited. This asserts the SOURCE of the content
    // separately from the code that reads it -- and it is the assertion that
    // has to be repointed, deliberately, by whoever moves the module.
    const templates = TEMPLATES_ROOT;
    expect(fs.existsSync(templates), `no templates at ${templates}`).toBe(true);
    for (const role of ["main", "worker", "coordinator", "roles"]) {
      const dir = path.join(templates, role);
      expect(fs.existsSync(dir), `missing role directory ${role}`).toBe(true);
      expect(fs.readdirSync(dir).length, role).toBeGreaterThan(0);
    }
    expect(fs.existsSync(path.join(templates, "main", "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(templates, "coordinator", "AGENTS.md"))).toBe(true);
  });
});
