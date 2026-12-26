/**
 * `skills.notes`: the read that puts a skill's accumulated notes on a screen.
 *
 * Notes had no reader outside a skill load, so the only way to see what an
 * agent had corrected was to ask it. These cases pin the shape the Skills page
 * renders: the homes in the order a load attaches them, each entry split into
 * the date it carries and what it says, and file order left alone.
 *
 * Directories come from `PLAYER_ONE_HOME` through the canon, never a literal, so the
 * two config-home spellings and the k8s / bare-metal layouts stay decided in
 * one place. The catalog is mocked at its own module: a real one would sweep
 * on a timer, and no case here depends on a workspace BODY resolving.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./catalog/wiring.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  catalogResolve: async () => null,
  catalogWorkspaceSkillFileByDir: async () => null,
}));

import { resolvePlayerOneCustomSkillsDir } from "../../canon/paths.js";
import type { SkillNotesPayload } from "./rpc-notes.js";
import { buildSkillsHandlers } from "./rpc.js";

type Handler = (ctx: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, data: unknown) => void;
}) => Promise<void> | void;

const SKILL = "invoice-chasing";

let home: string;
let previousHome: string | undefined;
let workspace: string;

function writeNotes(dir: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "NOTES.md"), body, "utf8");
}

async function callNotes(
  params: Record<string, unknown>,
  workspaceForAgent = workspace,
): Promise<{ ok: boolean; data: unknown }> {
  const handlers = buildSkillsHandlers({
    resolveAgentWorkspaceDir: async () => workspaceForAgent,
    bundledRoots: () => [],
    log: { info: () => {}, warn: () => {} },
  }) as unknown as Record<string, Handler>;
  let result: { ok: boolean; data: unknown } | undefined;
  await handlers["skills.notes"]({
    params,
    respond: (ok, data) => {
      result = { ok, data };
    },
  });
  if (!result) {
    throw new Error("skills.notes did not respond");
  }
  return result;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skill-notes-rpc-"));
  previousHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = home;
  mkdirSync(join(home, ".1p"), { recursive: true });
  workspace = join(home, "workspace");
  mkdirSync(join(workspace, "skills"), { recursive: true });
});

afterEach(() => {
  if (previousHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = previousHome;
  }
  rmSync(home, { recursive: true, force: true });
});

describe("skills.notes", () => {
  it("groups both homes shared-first and splits each entry from its date", async () => {
    writeNotes(
      join(resolvePlayerOneCustomSkillsDir(), SKILL),
      "- 2026-08-14 [lesson] Chase on the due date, not the day after.\n" +
        "- May 5th 2026 Always attach the original invoice.\n",
    );
    writeNotes(join(workspace, "skills", SKILL), "- 2026-08-20 Rita pays on the 1st; do not chase her before then.\n");

    const { ok, data } = await callNotes({ name: SKILL, workspaceDir: workspace });

    expect(ok).toBe(true);
    const payload = data as SkillNotesPayload;
    expect(payload.name).toBe(SKILL);
    // Shared first, then the agent's own: the order a skill load attaches them
    // in, so the page reads the way the agent does.
    expect(payload.sources).toEqual([
      {
        kind: "shared",
        entries: [
          {
            text: "[lesson] Chase on the due date, not the day after.",
            date: "2026-08-14",
          },
          { text: "Always attach the original invoice.", date: "2026-05-05" },
        ],
      },
      {
        kind: "agent",
        entries: [
          {
            text: "Rita pays on the 1st; do not chase her before then.",
            date: "2026-08-20",
          },
        ],
      },
    ]);
  });

  it("keeps an undated note and the file's own newest-first order", async () => {
    writeNotes(
      join(resolvePlayerOneCustomSkillsDir(), SKILL),
      "- 2026-08-14 The newest lesson.\n- An older note with no date.\n",
    );

    const { data } = await callNotes({ name: SKILL, workspaceDir: workspace });

    expect((data as SkillNotesPayload).sources).toEqual([
      {
        kind: "shared",
        entries: [
          { text: "The newest lesson.", date: "2026-08-14" },
          { text: "An older note with no date.", date: null },
        ],
      },
    ]);
  });

  it("answers with no sources at all when a skill has collected nothing", async () => {
    const { ok, data } = await callNotes({ name: SKILL, workspaceDir: workspace });

    expect(ok).toBe(true);
    expect(data).toEqual({ name: SKILL, sources: [] });
  });

  it("names the agent whose own notes it read when the caller names one", async () => {
    writeNotes(join(workspace, "skills", SKILL), "- 2026-08-20 A private lesson.\n");

    const { data } = await callNotes({ name: SKILL, agentId: "rita" });

    expect(data).toEqual({
      name: SKILL,
      agentId: "rita",
      sources: [{ kind: "agent", entries: [{ text: "A private lesson.", date: "2026-08-20" }] }],
    });
  });

  it("refuses a name that is not a skill slug", async () => {
    const { ok, data } = await callNotes({ name: "../../etc/passwd" });

    expect(ok).toBe(false);
    expect(data).toEqual({ error: "name must be a slug of [a-zA-Z0-9_-]" });
  });
});
