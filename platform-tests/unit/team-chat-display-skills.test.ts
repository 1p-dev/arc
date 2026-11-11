/**
 * What the skills teach about the team message display.
 *
 * An operator told their main agent again and again to stop showing the
 * agents' messages. The agent apologised, promised and invented workarounds,
 * because nothing told it that how those messages show is the operator's
 * setting and that it can change it. The rule lives once, in the web chat's
 * channel skill (`channel-webchat`), which loads on every web chat turn, where
 * the cards are drawn; it left `nano-team` when that became three lines on
 * teams (2026-11-11). The skills that describe team cards say the cards are
 * drawn by that setting rather than promising the operator sees them.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const read = (relative: string) => readFileSync(join(root, relative), "utf8");
const body = (text: string) => text.slice(text.indexOf("\n---", 3) + 4);

describe("the prompt of a web chat", () => {
  const webchat = read("runtime/assets/skills/channel-webchat/SKILL.md");

  it("channel-webchat says the display is a setting the agent changes, and that it keeps answering teammates", () => {
    const at = webchat.indexOf("see less (or more) of the agents' messages");
    expect(at).toBeGreaterThan(-1);
    const line = webchat.slice(at, webchat.indexOf("\n", at));
    expect(line).toContain("That is a display setting, not your behaviour");
    expect(line).toContain("`team_chat_display` (show, compact or hide)");
    expect(line).toContain("Keep answering teammates with `teammate` send in every mode");
    expect(line).toContain("never apologise, stop replying or reroute work to hide them");
  });

  it("nano-team no longer carries it, so the rule has one home", () => {
    expect(body(read("runtime/assets/skill-data/nano-team/SKILL.md"))).not.toContain("team_chat_display");
  });

  it("the narration rules and nano-delegate no longer promise the operator sees every card", () => {
    const narration = read("runtime/assets/skills/channel-webchat/SKILL.md");
    expect(narration).not.toContain("the tool call and team-chat card already show it");
    expect(narration).toContain("Do not narrate a `teammate` reply, whatever the operator's display setting.");
    const delegate = read("runtime/assets/skill-data/nano-delegate/SKILL.md");
    expect(delegate).not.toContain("The operator sees both team-chat cards");
    expect(delegate).toContain("Both team-chat cards are in the operator's chat, so add only synthesis");
  });
});

describe("the loaded skills", () => {
  it("delegate says the cards are drawn by the operator's setting and still are not repeated", () => {
    const delegate = read("runtime/assets/skills/delegate/SKILL.md");
    expect(delegate).toContain("drawn as their display setting says (`team_chat_display`: show, compact or hide)");
    expect(delegate).toContain("even when their display setting folds or hides it");
    // Lane cards-steering: GPT-6 Sol handed "which of these should I book?" to Wanda with the hotels already in the chat.
    expect(delegate).toContain("When the data is already in the chat, show it yourself; do not hand it to a helper.");
  });

  it("player-one-ui describes the three modes and where the operator sets them", () => {
    const ui = read("runtime/assets/skill-data/player-one-ui/SKILL.md");
    expect(ui).toContain("**Team messages, all chats** (**Show**, **Compact**, **Hide**)");
    expect(ui).toContain("**Messages between agents**");
    expect(ui).toContain("main ↔ researcher · 6 messages");
    expect(ui).toContain("A helper's own chat, and a chat another installation started, always show every card.");
  });

  it("operator-notes says the card holds the display and which tool sets it", () => {
    const notes = read("runtime/assets/skills/operator-notes/SKILL.md");
    expect(notes).toContain("## The team message display");
    expect(notes).toContain("`team_chat_display`");
  });
});
