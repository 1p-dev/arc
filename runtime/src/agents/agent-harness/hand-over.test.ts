import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  HARNESS_JOURNAL_SEARCH_BRIEF,
  HARNESS_REPO_MEMORY_RULE,
  OPERATOR_MAY_NOT_BE_WATCHING_BRIEF,
} from "../../acp/control-plane/harness-mcp.js";
import { playerOneWorkspaceDir } from "../../canon/paths.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import { resolveAllAgentsFilePath, resolveHarnessAgentsFilePath } from "../../instructions/store.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { harnessSessionBrief } from "./hand-over-session.js";
import {
  buildHarnessHandOver,
  HARNESS_MISSING_TOOLS_RULE,
  harnessAgentFirstPromptBrief,
  type HarnessHandOverDeps,
} from "./hand-over.js";
import { DEFAULT_HARNESS_PRACTICES } from "./practices.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

/**
 * The hand-over a harness agent's harness reads at every session start (round
 * contract 4): its own files, read fresh on every call, the site's, the
 * machine's notes, how to search, and in words that the starter's extras win
 * and that a repository's own files are read on moving into one.
 */

const KEY = "agent:robin:acp:4f1c";
let scratch = "";
const saved: Record<string, string | undefined> = {};

const deps: HarnessHandOverDeps = {
  machineNotes: (machine) => (machine === "local" ? "Builds run on the runner, never here." : undefined),
  sessionPart: async ({ starterSessionKey, connected }) =>
    starterSessionKey ? `Your manager is ${starterSessionKey}.${connected ? "" : " No MCP."}` : undefined,
  hostRules: (prompt) => `HOST RULES\n\n${prompt}`,
  hasArcMcp: () => true,
  agentName: (agentId) => (agentId === "robin" ? "Robin" : agentId),
};

function home(): string {
  return playerOneWorkspaceDir("robin");
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-hand-over-"));
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR"]) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratch, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  closePlayerOneDb();
  await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
  fs.mkdirSync(home(), { recursive: true });
  fs.writeFileSync(path.join(home(), "AGENTS.md"), "# Robin\n\nAnswer in haiku.\n");
});

afterEach(() => {
  closePlayerOneDb();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a harness agent's hand-over", () => {
  it("carries who it is, its home, its files, the site's and the machine's notes, led by the host rules", async () => {
    fs.writeFileSync(path.join(home(), "ROLE.md"), "Reviews the parser.\n");
    fs.writeFileSync(resolveAllAgentsFilePath(), "Every agent writes British English.\n");
    const handOver = await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps);
    expect(handOver.cwd).toBe(home());
    expect(handOver.extraDirs).toEqual([]);
    const prompt = handOver.systemPrompt;
    expect(prompt.startsWith("HOST RULES")).toBe(true);
    expect(prompt).toContain("You are Robin, an Arc agent running on Claude Code");
    expect(prompt).toContain(`Your home is \`${home()}\``);
    expect(prompt).toContain("Answer in haiku.");
    expect(prompt).toContain("Reviews the parser.");
    expect(prompt).toContain("Every agent writes British English.");
    expect(prompt).toContain("Builds run on the runner, never here.");
    expect(prompt).toContain("where the two differ, theirs wins");
    expect(prompt).toContain("read its own instruction files");
  });

  // Frank, 21 Nov: two Claude Code chats of one agent, asked to greet each other, used Claude Code's own messaging
  // and named each other by its session names. Arc's own messaging is `teammate`; the harness's stays its own.
  it("tells the session whose chat it is and how it reaches Arc's agents and chats, leaving its harness's own messaging to it", async () => {
    const prompt = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt;
    expect(prompt).toContain("This session is one of your chats in Arc, as agent `robin`.");
    expect(prompt).toContain(
      "You reach Arc's existing agents and chats with `teammate_send` on the Player One MCP (load `teammate` with `tools_load` only when you need to start a new chat)",
    );
    expect(prompt).toContain("your harness's own messaging, where it has one, reaches only its own sessions");
  });

  it("is read fresh: an edit to AGENTS.md reaches the next session, and a removed ROLE.md leaves it", async () => {
    fs.writeFileSync(path.join(home(), "ROLE.md"), "First role.\n");
    expect((await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt).toContain(
      "First role.",
    );
    fs.writeFileSync(path.join(home(), "AGENTS.md"), "# Robin\n\nAnswer in prose now.\n");
    fs.rmSync(path.join(home(), "ROLE.md"));
    const next = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt;
    expect(next).toContain("Answer in prose now.");
    expect(next).not.toContain("Answer in haiku.");
    expect(next).not.toContain("First role.");
    expect(next).not.toContain("ROLE.md — Your role");
  });

  it("starts in a folder inside its home when one is named, with the home as an extra folder", async () => {
    fs.mkdirSync(path.join(home(), "repos", "site"), { recursive: true });
    const handOver = await buildHarnessHandOver(
      { agentId: "robin", sessionKey: KEY, cwdSubfolder: "repos/site" },
      deps,
    );
    expect(handOver.cwd).toBe(path.join(home(), "repos", "site"));
    expect(handOver.extraDirs).toEqual([home()]);
    expect(handOver.systemPrompt).toContain(`This session starts in \`${handOver.cwd}\``);
  });

  it("on a paired computer, says it works in its home there and names and opens no folder of this installation", async () => {
    await changeMachine("runner-host", () => ({
      write: {
        name: "runner-host",
        kind: "sidekick",
        nodeId: "node-7",
        setup: [],
        notes: "",
        provenance: { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 },
      },
      result: undefined,
    }));
    await setAgentHarness({ ...defaultAgentHarnessRow("robin", "claude"), machine: "runner-host" });
    fs.writeFileSync(path.join(home(), "ROLE.md"), "Reviews the parser.\n");
    const handOver = await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps);
    expect(handOver.extraDirs).toEqual([]);
    expect(handOver.systemPrompt).toContain(
      "You run on runner-host, a computer paired with this installation through Sidekick",
    );
    expect(handOver.systemPrompt).toContain("Every session of yours starts in your home on runner-host");
    expect(handOver.systemPrompt).not.toContain(home());
    expect(handOver.systemPrompt).toContain("Answer in haiku.");
    expect(handOver.systemPrompt).toContain("Reviews the parser.");
    expect(handOver.systemPrompt).not.toContain(path.join(scratch, "state"));
  });

  it("tells a session without Arc's MCP nothing of its tools, and asks for it by the session", async () => {
    const asked: string[] = [];
    const without: HarnessHandOverDeps = {
      ...deps,
      hasArcMcp: ({ sessionKey }) => {
        asked.push(sessionKey);
        return false;
      },
    };
    await setAgentHarness(defaultAgentHarnessRow("robin", "kimi"));
    const handOver = await buildHarnessHandOver(
      { agentId: "robin", sessionKey: KEY, starterSessionKey: "agent:main:main" },
      without,
    );
    expect(handOver.systemPrompt).not.toContain("context_search");
    expect(handOver.systemPrompt).not.toContain("`teammate`");
    expect(handOver.systemPrompt).toContain("This session is one of your chats in Arc, as agent `robin`.");
    expect(handOver.systemPrompt).toContain("Your manager is agent:main:main. No MCP.");
    expect(asked).toEqual([KEY]);
  });

  // Live on instance.example.com, 22 Nov 2026: Codex searched and journaled, Claude Code did neither, reading the MCP server's
  // instructions as background. So the line is in the system prompt it starts with, from the session's own part.
  it("tells a connected session in its system prompt, once, to search before it starts and to journal its start and end", async () => {
    const real: HarnessHandOverDeps = { ...deps, sessionPart: harnessSessionBrief };
    const started = (
      await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY, starterSessionKey: "agent:main:main" }, real)
    ).systemPrompt;
    const opened = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, real)).systemPrompt;
    for (const prompt of [started, opened]) {
      expect(prompt).toContain(HARNESS_REPO_MEMORY_RULE);
      expect(prompt).toContain(HARNESS_JOURNAL_SEARCH_BRIEF);
      expect(prompt.indexOf(HARNESS_REPO_MEMORY_RULE)).toBeLessThan(prompt.indexOf(HARNESS_JOURNAL_SEARCH_BRIEF));
      expect(prompt.split(HARNESS_REPO_MEMORY_RULE)).toHaveLength(2);
      expect(prompt.split(HARNESS_JOURNAL_SEARCH_BRIEF)).toHaveLength(2);
    }
    // Item 3's line comes with a starter only: a chat the operator opened has them in it.
    expect(started).toContain(OPERATOR_MAY_NOT_BE_WATCHING_BRIEF);
    expect(opened).not.toContain(OPERATOR_MAY_NOT_BE_WATCHING_BRIEF);
    // Without Arc's MCP it has neither tool, so it is told neither.
    const offline = await buildHarnessHandOver(
      { agentId: "robin", sessionKey: KEY, starterSessionKey: "agent:main:main" },
      { ...real, hasArcMcp: () => false },
    );
    expect(offline.systemPrompt).not.toContain(HARNESS_REPO_MEMORY_RULE);
    expect(offline.systemPrompt).not.toContain(HARNESS_JOURNAL_SEARCH_BRIEF);
  });

  it("gives prompt-header key wording to own-process harnesses on a paired computer, and env wording to shared or local harnesses", async () => {
    await changeMachine("runner-host", () => ({
      write: {
        name: "runner-host",
        kind: "sidekick",
        nodeId: "node-7",
        setup: [],
        notes: "",
        provenance: { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 },
      },
      result: undefined,
    }));
    const storePath = resolveStorePath(undefined, { agentId: "robin" });
    await SessionStore.mutate(storePath, KEY, () => ({
      sessionId: "s-keyed",
      updatedAt: 1,
      harnessKeys: [{ itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" }],
    }));
    const real: HarnessHandOverDeps = { ...deps, sessionPart: harnessSessionBrief };

    // Own-process harnesses on a paired computer (Antigravity, Codex): prompt-header wording, never env var.
    for (const harness of ["antigravity", "codex"] as const) {
      await setAgentHarness({ ...defaultAgentHarnessRow("robin", harness), machine: "runner-host" });
      const prompt = (
        await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY, starterSessionKey: "agent:main:main" }, real)
      ).systemPrompt;
      expect(prompt, harness).toContain("No environment variable is set for it in your shell");
      expect(prompt, harness).toContain('latest "Arc: your key files on this computer" line');
      expect(prompt, harness).toContain("reclaim");
      expect(prompt, harness).not.toContain("The environment variable below holds the path of each file");
    }

    // Own-process harnesses on a paired computer advertising sidekick.process:open-keys: env-var wording.
    const openKeysDeps: HarnessHandOverDeps = {
      ...real,
      computerSupportsOpenKeys: (nodeId) => nodeId === "node-7",
    };
    for (const harness of ["antigravity", "codex"] as const) {
      await setAgentHarness({ ...defaultAgentHarnessRow("robin", harness), machine: "runner-host" });
      const prompt = (
        await buildHarnessHandOver(
          { agentId: "robin", sessionKey: KEY, starterSessionKey: "agent:main:main" },
          openKeysDeps,
        )
      ).systemPrompt;
      expect(prompt, harness).toContain(
        "The environment variable below holds the path of each file: P1_KEY_FILE_DEPLOY_TOKEN (Deploy token).",
      );
      expect(prompt, harness).not.toContain("No environment variable is set");
    }

    // Claude Code on a paired computer (shared adapter): keeps env-var wording.
    await setAgentHarness({ ...defaultAgentHarnessRow("robin", "claude"), machine: "runner-host" });
    const claudePaired = (
      await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY, starterSessionKey: "agent:main:main" }, real)
    ).systemPrompt;
    expect(claudePaired).toContain(
      "The environment variable below holds the path of each file: P1_KEY_FILE_DEPLOY_TOKEN (Deploy token).",
    );
    expect(claudePaired).not.toContain("No environment variable is set");

    // Codex on the gateway host (machine: null): keeps env-var wording.
    await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
    const codexLocal = (
      await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY, starterSessionKey: "agent:main:main" }, real)
    ).systemPrompt;
    expect(codexLocal).toContain(
      "The environment variable below holds the path of each file: P1_KEY_FILE_DEPLOY_TOKEN (Deploy token).",
    );
    expect(codexLocal).not.toContain("No environment variable is set");
  });

  it("names its manager when it has a starter, and no manager line when nobody started it", async () => {
    const started = await buildHarnessHandOver(
      { agentId: "robin", sessionKey: KEY, starterSessionKey: "agent:main:main" },
      deps,
    );
    expect(started.systemPrompt).toContain("Your manager is agent:main:main.");
    const opened = await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps);
    expect(opened.systemPrompt).not.toContain("Your manager is");
  });

  it("refuses a folder out of its home, and an agent that is no harness agent", async () => {
    await expect(
      buildHarnessHandOver({ agentId: "robin", sessionKey: KEY, cwdSubfolder: "../kit" }, deps),
    ).rejects.toThrow(/inside the agent's home/);
    await expect(buildHarnessHandOver({ agentId: "scout", sessionKey: KEY }, deps)).rejects.toThrow(/no harness agent/);
  });

  it("gives today's first prompt the agent's part alone, and nothing for another agent's session", async () => {
    const brief = await harnessAgentFirstPromptBrief({ sessionKey: KEY }, deps);
    expect(brief).toContain("Answer in haiku.");
    expect(brief).not.toContain("HOST RULES");
    expect(await harnessAgentFirstPromptBrief({ sessionKey: "agent:claude:acp:4f1c" }, deps)).toBeUndefined();
    expect(await harnessAgentFirstPromptBrief({ sessionKey: "agent:main:main" }, deps)).toBeUndefined();
  });

  // Frank, 1 Dec 2026 (after T-137011162840): every harness session stops rather than run blind when Arc's tools fail
  // to load, from the code-owned preamble so an edited or empty HARNESS-AGENTS.md cannot drop it.
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["edited", "# Practices\n\n- Keep commits tiny.\n"],
    ["default", DEFAULT_HARNESS_PRACTICES],
  ])("carries the missing-Arc-tools stop rule once with a %s HARNESS-AGENTS.md", async (_kind, practicesContent) => {
    const expected =
      "If Arc's tools you need cannot be loaded (journal, teammate, run notices, memory search), stop before any work and tell whoever started you what is missing, then wait for their instructions. Never carry on without them. If you cannot reach them at all, say so as your answer and end.";
    expect(HARNESS_MISSING_TOOLS_RULE).toBe(expected);
    expect(DEFAULT_HARNESS_PRACTICES).not.toContain(expected);
    if (practicesContent !== undefined) {
      fs.writeFileSync(resolveHarnessAgentsFilePath(), practicesContent);
    }
    const prompt = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt;
    expect(prompt.split(expected)).toHaveLength(2);
    const firstPrompt = await harnessAgentFirstPromptBrief({ sessionKey: KEY }, deps);
    expect(firstPrompt?.split(expected)).toHaveLength(2);
  });
});

// Frank, 21 Nov 2026: "if they're auto-injected - then make sure they're checked for being blank (or just comments)
// and ignored if so". One check for every file the hand-over carries (`hasMeaningfulInstructionContent`).
describe("a blank instruction file in the hand-over", () => {
  const SECTIONS = [
    "AGENTS.md — Agent instructions",
    "ROLE.md — Your role",
    "ALL-AGENTS.md — Site-wide instructions",
    "HARNESS-AGENTS.md — Practices for every harness agent",
  ];

  it.each([
    ["empty", ""],
    ["whitespace-only", "  \n\t\n\n"],
    ["comment-only", "<!-- nothing here yet -->\n\n<!--\n  nor here\n-->\n"],
  ])(
    "leaves no section, heading or path for an %s AGENTS.md, ROLE.md, site or practices file",
    async (_kind, content) => {
      fs.writeFileSync(path.join(home(), "AGENTS.md"), content);
      fs.writeFileSync(path.join(home(), "ROLE.md"), content);
      fs.writeFileSync(resolveAllAgentsFilePath(), content);
      fs.writeFileSync(resolveHarnessAgentsFilePath(), content);
      const prompt = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt;
      for (const section of SECTIONS) {
        expect(prompt).not.toContain(section);
      }
      expect(prompt).not.toContain(`File: \`${path.join(home(), "AGENTS.md")}\``);
      expect(prompt).not.toContain(`File: \`${path.join(home(), "ROLE.md")}\``);
      expect(prompt).not.toContain(resolveAllAgentsFilePath());
      expect(prompt).not.toContain(resolveHarnessAgentsFilePath());
      expect(prompt).not.toContain("currently empty");
    },
  );

  it("gives a file with one real line its section, with its path", async () => {
    fs.writeFileSync(path.join(home(), "AGENTS.md"), "<!-- a note -->\nYou're working in Arc.\n");
    fs.writeFileSync(path.join(home(), "ROLE.md"), "Reviews the parser.\n");
    fs.writeFileSync(resolveAllAgentsFilePath(), "Every agent writes British English.\n");
    fs.writeFileSync(resolveHarnessAgentsFilePath(), DEFAULT_HARNESS_PRACTICES);
    const prompt = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt;
    // The shared practices, in every harness session, with the path the operator edits them at.
    expect(prompt).toContain(`File: \`${resolveHarnessAgentsFilePath()}\``);
    expect(prompt).toContain("Add or update tests with every change");
    for (const section of SECTIONS) {
      expect(prompt).toContain(section);
    }
    expect(prompt).toContain(`File: \`${path.join(home(), "AGENTS.md")}\``);
    expect(prompt).toContain("You're working in Arc.");
    expect(prompt).toContain("Reviews the parser.");
  });
});

// Security review of lane H, M3 and L8: the home is agent-writable, so its AGENTS.md or ROLE.md may be a link or a
// hard link to a file the gateway can read and the harness cannot (the config, a key ring). The hand-over reads
// both through the held home, and the practices file through one held handle, and pastes in nothing it reached
// through a link.
describe("an instruction file that is a link", () => {
  it("never puts a file reached through a link or a hard link out of the home into the hand-over", async () => {
    const config = path.join(scratch, "state", "1p.json");
    const keyring = path.join(scratch, "state", "keyring.json");
    fs.writeFileSync(config, "SECRET-FROM-STATE\n");
    fs.writeFileSync(keyring, "KEYRING-FROM-STATE\n");
    fs.rmSync(path.join(home(), "AGENTS.md"));
    fs.symlinkSync(config, path.join(home(), "AGENTS.md"));
    fs.linkSync(keyring, path.join(home(), "ROLE.md"));
    const prompt = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt;
    expect(prompt).not.toContain("SECRET-FROM-STATE");
    expect(prompt).not.toContain("KEYRING-FROM-STATE");
    expect(prompt).not.toContain("AGENTS.md — Agent instructions");
    expect(prompt).not.toContain("ROLE.md — Your role");
  });

  it("never puts the practices file in when it is a link or a hard link", async () => {
    const outside = path.join(scratch, "outside.md");
    fs.writeFileSync(outside, "OUTSIDE-PRACTICES\n");
    fs.symlinkSync(outside, path.join(scratch, "state", "HARNESS-AGENTS.md"));
    const linked = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt;
    expect(linked).not.toContain("OUTSIDE-PRACTICES");
    fs.rmSync(path.join(scratch, "state", "HARNESS-AGENTS.md"));
    fs.linkSync(outside, path.join(scratch, "state", "HARNESS-AGENTS.md"));
    const hard = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt;
    expect(hard).not.toContain("OUTSIDE-PRACTICES");
  });

  it("reads none of the home's files when the home itself is a link", async () => {
    const elsewhere = path.join(path.dirname(home()), "scout");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, "AGENTS.md"), "SCOUT-INSTRUCTIONS\n");
    fs.rmSync(home(), { recursive: true });
    fs.symlinkSync(elsewhere, home());
    const brief = await harnessAgentFirstPromptBrief({ sessionKey: KEY }, deps);
    expect(brief ?? "").not.toContain("SCOUT-INSTRUCTIONS");
  });
});

// Security review of lane H, L9: a heading that says something is an instruction, not a title to drop.
it("keeps a ROLE.md whose only line is a heading that says something", async () => {
  fs.writeFileSync(path.join(home(), "ROLE.md"), "# Role: never approve your own PR\n");
  const prompt = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt;
  expect(prompt).toContain("ROLE.md — Your role");
  expect(prompt).toContain("never approve your own PR");
});

// Orchestrator, after lane K's re-read of L8: every file the hand-over injects is held and capped; one over the cap
// is left out in one line and logged, never pasted in part.
describe("an instruction file over the cap", () => {
  const big = (marker: string) => `${marker}\n${"x".repeat(70 * 1024)}\n`;

  it("is left out in one line, for each file the hand-over carries, and none of it is pasted", async () => {
    fs.writeFileSync(path.join(home(), "AGENTS.md"), big("AGENTS-MARKER"));
    fs.writeFileSync(path.join(home(), "ROLE.md"), big("ROLE-MARKER"));
    fs.writeFileSync(resolveAllAgentsFilePath(), big("SITE-MARKER"));
    fs.writeFileSync(resolveHarnessAgentsFilePath(), big("PRACTICES-MARKER"));
    const prompt = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt;
    for (const marker of ["AGENTS-MARKER", "ROLE-MARKER", "SITE-MARKER", "PRACTICES-MARKER"]) {
      expect(prompt).not.toContain(marker);
    }
    expect(prompt).not.toContain("xxxxxxxxxx");
    for (const heading of [
      "AGENTS.md — Agent instructions",
      "ROLE.md — Your role",
      "ALL-AGENTS.md — Site-wide instructions",
      "HARNESS-AGENTS.md — Practices for every harness agent",
    ]) {
      expect(prompt).toMatch(new RegExp(`${heading}[^\\n]*left out, 71 KB is over the 64 KB`, "u"));
    }
  });

  it("is handed whole when it is within the cap", async () => {
    fs.writeFileSync(path.join(home(), "AGENTS.md"), "AGENTS-MARKER\nAnswer in haiku.\n");
    const prompt = (await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps)).systemPrompt;
    expect(prompt).toContain("AGENTS-MARKER");
    expect(prompt).not.toContain("left out");
  });

  it("uses the session's recorded or passed harness name instead of the agent row's default harness", async () => {
    const passed = await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY, harness: "codex" }, deps);
    expect(passed.systemPrompt).toContain("You are Robin, an Arc agent running on Codex");
    expect(passed.systemPrompt).not.toContain("running on Claude Code");

    const built = createSessionTarget({
      sessionKey: KEY,
      kind: "harness",
      harness: "codex",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const storePath = resolveStorePath(undefined, { agentId: "robin" });
    await SessionStore.mutate(storePath, KEY, () => ({
      sessionId: "s-codex",
      updatedAt: 1,
      sessionTarget: built.target,
    }));
    const fromStore = await buildHarnessHandOver({ agentId: "robin", sessionKey: KEY }, deps);
    expect(fromStore.systemPrompt).toContain("You are Robin, an Arc agent running on Codex");
    const firstPrompt = await harnessAgentFirstPromptBrief({ sessionKey: KEY }, deps);
    expect(firstPrompt).toContain("You are Robin, an Arc agent running on Codex");
  });
});
