/**
 * The team message display vocabulary, and the UI's copy of it.
 *
 * The runtime owns the modes and the default (`runtime/src/infra/team-chat-display.ts`).
 * The UI cannot import runtime source, so `ui/src/lib/team-chat-display.ts`
 * keeps the same list -- the "UI copy across the wire" case the root AGENTS.md
 * names. Without this, a mode added on one side would be written by an agent
 * and drawn by the UI as the default, silently.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_TEAM_CHAT_DISPLAY, TEAM_CHAT_DISPLAY_MODES } from "../../runtime/src/infra/team-chat-display.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const uiSource = fs.readFileSync(path.join(repoRoot, "ui/src/lib/team-chat-display.ts"), "utf8");

describe("the UI's copy of the team message display vocabulary", () => {
  it("lists the same modes, in the same order", () => {
    const match = /export const TEAM_CHAT_DISPLAY_MODES = \[([^\]]*)\] as const;/u.exec(uiSource);
    expect(match, "TEAM_CHAT_DISPLAY_MODES not found in the UI module").not.toBeNull();
    const uiModes = [...(match?.[1] ?? "").matchAll(/"([a-z]+)"/gu)].map((m) => m[1]);
    expect(uiModes).toEqual([...TEAM_CHAT_DISPLAY_MODES]);
  });

  it("has the same default, show: nothing changes until someone picks a mode", () => {
    expect(DEFAULT_TEAM_CHAT_DISPLAY).toBe("show");
    expect(uiSource).toContain(
      `export const DEFAULT_TEAM_CHAT_DISPLAY: TeamChatDisplayMode = "${DEFAULT_TEAM_CHAT_DISPLAY}";`,
    );
  });
});
