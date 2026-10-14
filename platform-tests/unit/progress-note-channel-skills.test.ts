/**
 * What the skills teach about `[*]` progress notes on every channel.
 *
 * The agent writes its narration as `[*]` notes on every turn, wherever the
 * turn came from, so the web chat shows a channel-started turn's progress the
 * way it shows its own (operator ruling, 2026-10-02). The runtime removes the
 * notes from everything it sends to a channel (`infra/outbound/progress-notes.ts`
 * and the voice paths), so a channel never receives one.
 *
 * Two places carry the rule. `nano-narration` is in every agent's base prompt
 * on every turn; each channel skill says it again where the agent reads that
 * channel's rules, because the older rule there ("no `[*]` lines on this
 * channel") is what the agent would otherwise follow. A channel skill added
 * later is held to the same.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const read = (relative: string) => readFileSync(join(root, relative), "utf8");

/** Skills for a surface that draws progress notes, or that the agent does not write replies through. */
const NOT_A_REPLY_CHANNEL = new Set([
  // The web chat draws the notes itself.
  "channel-webchat",
  // Reading a call another model held; the agent's replies go to the web chat.
  "channel-remote-live-voice",
]);

describe("progress notes on every channel", () => {
  it("nano-narration writes narration as notes on every channel and says Player One keeps them off channels", () => {
    const narration = read("runtime/assets/skill-data/nano-narration/SKILL.md");
    expect(narration).toContain("Put each narration sentence on its own line starting with `[*]`, on every channel.");
    expect(narration).toContain("Player One removes them from everything it sends to a channel");
    expect(narration).not.toContain("never start a line with `[*]`");
    expect(narration).not.toContain("belongs to the Player One web chat alone");
  });

  it("the skill for every channel the agent replies through says to narrate in notes there too", () => {
    const channelSkills = readdirSync(join(root, "runtime/assets/skills")).filter(
      (name) => name.startsWith("channel-") && !NOT_A_REPLY_CHANNEL.has(name),
    );
    // Control: the scan finds the channel skills, so a pass is not an empty loop.
    expect(channelSkills).toEqual(
      expect.arrayContaining(["channel-telegram", "channel-slack", "channel-email", "channel-voice"]),
    );
    for (const name of channelSkills) {
      const skill = read(`runtime/assets/skills/${name}/SKILL.md`);
      expect(skill, name).toContain("`[*]` progress notes");
      expect(skill, name).not.toMatch(/No `\[\*\]` progress lines/);
    }
  });

  it("no skill marks an active TODO item with the progress-note marker", () => {
    for (const path of ["runtime/assets/skills/todos/SKILL.md", "runtime/assets/skill-data/nano-todo/SKILL.md"]) {
      const skill = read(path);
      expect(skill, path).toContain("`[>]` active");
      expect(skill, path).not.toContain("`[*]` active");
    }
  });
});
