/**
 * What the skills teach about `[*]` progress notes off the web chat.
 *
 * In Slack an operator saw "[*] I'll check what you're saying yes to before
 * acting.": a progress note, which only the web chat draws (on its progress
 * line), sent to a channel as a line of the reply. The runtime strips notes
 * from everything it sends to a channel (`infra/outbound/progress-notes.ts`);
 * these skills are what keeps the agent from writing one there at all.
 *
 * Two places carry the rule. `nano-narration` is in every agent's base prompt
 * on every turn, so it is the one that reaches a channel with no skill of its
 * own (Slack, Discord, Signal); it names how the agent tells the web chat from
 * the rest. Each channel skill says it again where the agent reads that
 * channel's rules, and a channel skill added later is held to the same.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const read = (relative: string) => readFileSync(join(root, relative), "utf8");

/** Skills for a surface that draws progress notes, or that the agent does not write replies through. */
const NOT_A_REPLY_CHANNEL = new Set([
  // The web chat is where the marker belongs.
  "channel-webchat",
  // Reading a call another model held; the agent's replies go to the web chat.
  "channel-remote-live-voice",
]);

describe("progress notes off the web chat", () => {
  it("nano-narration keeps the marker to the web chat and says how to tell where you are", () => {
    const narration = read("runtime/assets/skill-data/nano-narration/SKILL.md");
    expect(narration).toContain(
      "you are in the web chat when the `channel-webchat` skill is loaded this turn",
    );
    expect(narration).toContain(
      "never start a line with `[*]`, even when earlier turns of this chat did",
    );
    expect(narration).not.toContain("Elsewhere, the plain sentence.");
  });

  it("the skill for every channel the agent replies through says not to write one there", () => {
    const channelSkills = readdirSync(join(root, "runtime/assets/skills")).filter(
      (name) => name.startsWith("channel-") && !NOT_A_REPLY_CHANNEL.has(name),
    );
    // Control: the scan finds the channel skills, so a pass is not an empty loop.
    expect(channelSkills).toEqual(
      expect.arrayContaining(["channel-telegram", "channel-whatsapp", "channel-email"]),
    );
    for (const name of channelSkills) {
      const skill = read(`runtime/assets/skills/${name}/SKILL.md`);
      expect(skill, name).toContain("`[*]` progress line");
    }
  });
});
