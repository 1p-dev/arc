/**
 * A harness worker in an arc is given its role skill (`arc-worker`, which replaced `arc-harness` in the arc skills
 * redesign of 24 Nov 2026) in its hand-over, with the skill's notes, and is never sent to read a file for it. Live on a paired computer (23 Nov 2026): the hand-over said "Read
 * `~/.1p/skill-data/arc-harness/SKILL.md` first", a path under the gateway's config home that does not exist
 * there, so every harness's first instruction failed (T-7b503022539d).
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ARC_CODING_WORKER_HEADING, extractSkillSection } from "../../acp/control-plane/arc-worker-skill.js";
import { readSkillNoteSources } from "../skills/notes.js";
import { resolveSkillWithContext } from "../skills/resolution.js";
import { harnessSessionBrief } from "./hand-over-session.js";

vi.mock("../../acp/control-plane/arc-tree.runtime.js", () => ({ isHarnessInArc: vi.fn(async () => true) }));
vi.mock("../../acp/runtime/session-meta.js", () => ({ readAcpSessionEntry: vi.fn(() => undefined) }));
vi.mock("../../acp/harness-manager.js", () => ({ harnessManagerName: vi.fn(() => "Test manager") }));
vi.mock("../skills/resolution.js", () => ({ resolveSkillWithContext: vi.fn() }));
vi.mock("../skills/sync.js", () => ({ discoverWorkspaceSkills: vi.fn() }));
vi.mock("../skills/project-skill-scope.js", () => ({
  projectSkillScope: vi.fn(() => ({ scope: true })),
  readScopeNoteOverlay: vi.fn(async () => null),
}));
vi.mock("../skills/notes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../skills/notes.js")>()),
  readSkillNoteSources: vi.fn(),
}));

const SESSION = "agent:arc-coder:acp:11111111-1111-4111-8111-111111111111";
const STARTER = "agent:manager:subagent:a2a-22222222-2222-4222-8222-222222222222";
/** Where the gateway installs the skill: a path on its own disk, not on the computer the harness runs on. */
const GATEWAY_SKILL_FILE = "/home/node/.1p/skill-data/arc-worker/SKILL.md";
const SHIPPED = fs.readFileSync(
  path.resolve(import.meta.dirname, "../../../assets/skill-data/arc-worker/SKILL.md"),
  "utf8",
);

function skillResolves(note: string | null) {
  vi.mocked(resolveSkillWithContext).mockResolvedValue({
    dir: path.dirname(GATEWAY_SKILL_FILE),
    skillFile: GATEWAY_SKILL_FILE,
    source: "child",
    content: SHIPPED,
  });
  vi.mocked(readSkillNoteSources).mockResolvedValue({ shared: note, user: null, project: null });
}

describe("a harness worker's role skill in its hand-over", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("carries the arc-worker skill and its notes, and names no file to read", async () => {
    skillResolves("A note the installation keeps on the skill.");
    const brief =
      (await harnessSessionBrief({ sessionKey: SESSION, starterSessionKey: STARTER, connected: true })) ?? "";

    // The skill itself, without its frontmatter, and the notes attached to it.
    expect(brief).toContain("<arc-worker skill>\n# Working in an arc");
    expect(brief).toContain("Get up to speed before any work.");
    expect(brief).not.toContain('description: "Experimental');
    expect(brief).toContain("A note the installation keeps on the skill.");
    // Nothing to read from a disk: neither the gateway's path nor an instruction to read one.
    expect(brief).not.toContain("skill-data/arc-worker");
    expect(brief).not.toContain(GATEWAY_SKILL_FILE);
    expect(brief).not.toMatch(/Read `[^`]+` first/);
    // Who its manager is, and the start it writes in the journal, as before.
    expect(brief).toContain('[From your manager "Test manager"');
    expect(brief).toContain("write your start in the journal (the journal tool, status active)");
  });

  // The cause behind the same task: a harness on a paired computer had `workspace_read_file` and never used it, and
  // ran `cat` on the gateway's paths a search gave it. Its own lines say how a workspace file is read, in an arc or not.
  it("tells the harness a workspace file is read with workspace_read_file, never from disk", async () => {
    skillResolves(null);
    const brief =
      (await harnessSessionBrief({ sessionKey: SESSION, starterSessionKey: STARTER, connected: true })) ?? "";

    expect(brief).toMatch(/A workspace file[^\n]*`workspace_read_file`[^\n]*never from disk/);
    // A bare `ws:<id>` also tags flow and provider rows: the line names the file rows it means.
    expect(brief).toContain("`ws:<id> <path>` row");
    expect(brief).toContain("a disk path in a search result is the gateway's");
  });

  it("says what a harness outside an arc is told when the skill does not resolve, rather than point at nothing", async () => {
    vi.mocked(resolveSkillWithContext).mockResolvedValue(null);
    const brief =
      (await harnessSessionBrief({ sessionKey: SESSION, starterSessionKey: STARTER, connected: true })) ?? "";

    expect(brief).not.toContain("arc-worker");
    expect(brief).toContain("manager_respond");
    expect(brief).toContain("`workspace_read_file`");
  });

  it("extracts only the worker section of arc-coding while keeping attached skill notes", () => {
    const codingSkill = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../../assets/skill-data/arc-coding/SKILL.md"),
      "utf8",
    );
    const withNotes = `${codingSkill}\n\n## Skill notes from shared folder\n\nKeep branches short.\n`;
    const cut = extractSkillSection(withNotes, ARC_CODING_WORKER_HEADING) ?? "";
    expect(cut.startsWith("## For the worker")).toBe(true);
    expect(cut).toContain("Can it be solved here?");
    expect(cut).toContain("Keep branches short.");
    expect(cut).not.toContain("## For the lead");
    expect(cut).not.toContain("## For setup");
    expect(extractSkillSection(codingSkill, "Missing heading")).toBeUndefined();
  });
});
