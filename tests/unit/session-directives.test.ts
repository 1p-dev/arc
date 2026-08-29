import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const sessionIndex = vi.hoisted(() => ({ get: vi.fn(() => undefined as unknown) }));
// The moved module imports the session index directly, so a double on the
// seam it no longer uses would be inert.
vi.mock("../../easyclaw/src/chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionIndexGet: sessionIndex.get,
}));

import {
  buildForgeSessionDirective,
  forgeActiveSessions,
  isForgeSession,
} from "../../easyclaw/src/agents/session-directives/forge.js";
import {
  buildFlowEditorDirective,
  flowEditorSessions,
  getFlowEditorState,
  isFlowEditorSession,
} from "../../easyclaw/src/agents/session-directives/flow-editor.js";

/**
 * CHUNK 13 PIN -- the two session directives, which had no test of their own:
 * the existing suites that touch them replace them with doubles.
 *
 * Both decide whether a session gets extra system-prompt text and force-loaded
 * skills. Both failure modes are silent -- the prompt is simply built without
 * the section, and the operator gets a generic assistant instead of the forge
 * or flow-editor behaviour, with nothing logged anywhere.
 *
 * The paths are the load-bearing part. The directives tell main to `read_file`
 * an ABSOLUTE path, because at runtime the cwd is the agent's workspace rather
 * than the config home, so a relative path is an ENOENT on the model's first
 * move. That absolute path must come from the resolver: a hardcoded
 * `~/.openclaw` works on one machine and is wrong on the next.
 */

let home: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "session-directives-"));
  for (const key of ["HOME", "OPENCLAW_STATE_DIR"]) savedEnv[key] = process.env[key];
  process.env.HOME = home;
  process.env.OPENCLAW_STATE_DIR = home;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  forgeActiveSessions.clear();
  flowEditorSessions.clear();
  sessionIndex.get.mockReset().mockReturnValue(undefined);
});

describe("the forge session flag", () => {
  it("is off for an unknown session and for an empty key", () => {
    expect(isForgeSession("agent:main:nope")).toBe(false);
    // An empty key must not be treated as a session at all -- `has("")` would
    // be a real lookup if anything ever set it.
    expect(isForgeSession("")).toBe(false);
    forgeActiveSessions.set("", Date.now());
    expect(isForgeSession("")).toBe(false);
  });

  it("is on exactly while the flag is set", () => {
    const key = "agent:main:main";
    forgeActiveSessions.set(key, Date.now());
    expect(isForgeSession(key)).toBe(true);
    forgeActiveSessions.delete(key);
    expect(isForgeSession(key)).toBe(false);
  });

  it("has NO durable fallback -- the flag is the only authority", () => {
    // Unlike the flow editor below, forge does not consult the session index.
    // A gateway restart therefore drops every forge session, by design; pin it
    // so the asymmetry is deliberate rather than discovered.
    sessionIndex.get.mockReturnValue({ kind: "forge" });
    expect(isForgeSession("agent:main:restarted")).toBe(false);
  });

  it("points at the forge skill by absolute path, under the resolved config home", () => {
    const directive = buildForgeSessionDirective();
    const skillPath = path.join(home, ".openclaw", "skills-main", "forge", "SKILL.md");
    const alternate = path.join(home, ".easy", "skills-main", "forge", "SKILL.md");
    const quoted = directive.includes(skillPath) || directive.includes(alternate);
    expect(quoted, `directive did not name the resolved skill path:\n${directive}`).toBe(true);
    // Absolute, and the directive says so in as many words.
    expect(directive).toContain("The skill path is absolute -- do not add a prefix.");
  });

  it("never emits a relative or home-relative skill path", () => {
    // The two ways this has to fail: a bare relative path, or a `~` the model
    // would pass to read_file verbatim.
    const directive = buildForgeSessionDirective();
    expect(directive).not.toMatch(/`~\//);
    expect(directive).not.toMatch(/`skills-main\//);
  });
});

describe("the flow-editor session state", () => {
  const key = "agent:main:flow";

  it("is on from the in-process map", () => {
    flowEditorSessions.set(key, {
      workspaceId: "ws-1",
      flowPath: "flows/a/FLOW.md",
      flowName: "Alpha",
      ts: Date.now(),
    });
    expect(isFlowEditorSession(key)).toBe(true);
    expect(getFlowEditorState(key)).toMatchObject({ flowName: "Alpha" });
  });

  it("falls back to the session index when the map is cold", () => {
    // THIS is the difference from forge: the map is a hot cache, the session
    // index is durable, so a flow-editor session survives a gateway restart.
    sessionIndex.get.mockReturnValue({ kind: "flow-editor" });
    expect(isFlowEditorSession(key)).toBe(true);
    expect(getFlowEditorState(key)).toBeUndefined();
  });

  it("does not treat some other indexed session kind as a flow editor", () => {
    sessionIndex.get.mockReturnValue({ kind: "chat" });
    expect(isFlowEditorSession(key)).toBe(false);
    expect(isFlowEditorSession("")).toBe(false);
  });

  it("names both skills by absolute path under the resolved config home", () => {
    const directive = buildFlowEditorDirective(key);
    for (const skill of ["flow-router", "flowdown"]) {
      const expected = path.join(home, ".openclaw", "skills", skill, "SKILL.md");
      const alternate = path.join(home, ".easy", "skills", skill, "SKILL.md");
      expect(
        directive.includes(expected) || directive.includes(alternate),
        `directive did not name the resolved ${skill} path:\n${directive}`,
      ).toBe(true);
    }
  });

  it("describes the flow when one is published, and says so when none is", () => {
    // The no-target branch is the one an operator hits first, by clicking
    // "Edit flow" before choosing anything.
    expect(buildFlowEditorDirective(key)).toContain("No flow target published yet");

    flowEditorSessions.set(key, {
      workspaceId: "ws-9",
      flowPath: "flows/beta/FLOW.md",
      flowName: "Beta",
      ts: Date.now(),
    });
    const withTarget = buildFlowEditorDirective(key);
    expect(withTarget).toContain("Beta");
    expect(withTarget).toContain("flows/beta/FLOW.md");
    expect(withTarget).toContain("ws-9");
    expect(withTarget).not.toContain("No flow target published yet");
  });
});
