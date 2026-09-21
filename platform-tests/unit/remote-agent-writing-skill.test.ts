import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  A2A_PAIRING_CODE_MAX_ATTEMPTS,
  A2A_PAIRING_CODE_TTL_MS,
} from "../../runtime/src/a2a/pairing-code.js";
import {
  VISITOR_AUTHOR_MODEL_MARKER,
  buildRemoteAuthorModelMarker,
} from "../../runtime/src/sessions/remote-author.js";

/**
 * Two pieces of guidance an agent reads about other installations, held to the
 * code they describe.
 *
 * `remote-agent-writing` is loaded at the moment an agent writes across the
 * wire, and an agent only knows that moment by what it SEES: `remote: true` on
 * a `teammate` result, or the marker on the message it is answering. If the
 * marker's wording moves and the skill's trigger does not, the skill is never
 * loaded again and nothing fails. So the trigger is compared with the marker's
 * owner.
 *
 * "Is this safe?" restates two numbers and must not promise what is planned
 * and not built (`planning/a2a-agent-sharing/docs/pairing-security.md`). Both
 * are pinned, so the lane that builds the planned wire finds the sentence it
 * has to change named here.
 */

const root = join(__dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

const skillPath = "runtime/assets/skills/remote-agent-writing/SKILL.md";
const skill = read(skillPath);
const router = read("runtime/assets/skill-data/nano-common-router/SKILL.md");
const delegate = read("runtime/assets/skills/delegate/SKILL.md");
const sharing = read("runtime/assets/skills/agent-sharing/SKILL.md");
const connections = read("runtime/assets/skill-data/ui-connections/SKILL.md");

describe("the remote-agent-writing skill", () => {
  it("exists where the bundled index will find it", () => {
    expect(existsSync(join(root, skillPath))).toBe(true);
    expect(skill).toMatch(/^name: remote-agent-writing$/m);
  });

  it("is reachable at both moments an agent writes across: the base router, and the skill that teaches the remote send", () => {
    // The shared agent answering a connected instance has no skill in hand, so
    // base-loaded prose is the only way it learns this one is there.
    expect(router).toContain("`remote-agent-writing`");
    // The sender learns the remote `teammate` path from `delegate` and nowhere
    // else, so that section is where it is sent on from.
    expect(delegate).toContain("`remote-agent-writing`");
    expect(sharing).toContain("`remote-agent-writing`");
  });

  it("is triggered by what an agent actually sees, in the words the runtime uses", () => {
    const opening = (marker: string) => marker.slice(0, marker.indexOf(":") + 1);
    const connected = opening(buildRemoteAuthorModelMarker({ kind: "agent", displayName: "Rae", peerId: "peer-1" }));
    const visitor = opening(VISITOR_AUTHOR_MODEL_MARKER);
    expect(connected).toBe("[Connected instance:");
    expect(visitor).toBe("[Public link:");
    for (const text of [router, skill]) {
      expect(text).toContain(connected);
      expect(text).toContain(visitor);
      expect(text).toContain("remote: true");
    }
    // The same marker for a person on a connected instance: one trigger covers both.
    expect(
      opening(buildRemoteAuthorModelMarker({ kind: "human", displayName: "Rae", peerId: "peer-1" })),
    ).toBe(connected);
  });

  it("says what is true of `[*]` lines: the runtime takes them out, and ordinary narration still crosses", () => {
    // `a2a/projection/public.ts` strips whole progress-note lines on both
    // routes, so the skill must not tell an agent they arrive over there, and
    // must not let it think narration in general is handled for it.
    expect(skill).toMatch(/a whole line that starts with `\[\*\]` is taken out on the way/);
    expect(skill).toMatch(/written as an ordinary sentence is not/);
    expect(skill).toMatch(/only `\[\*\]` lines sends nothing at all/);
    expect(skill).not.toMatch(/arrives as text in the answer/);
    const projection = read("runtime/src/a2a/projection/public.ts");
    expect(projection).toContain("stripProgressNoteLines(");
  });

  it("says what the operator asked it to say", () => {
    expect(skill).toContain("`[*]`");
    expect(skill).toContain("`workspace://`");
    expect(skill).toMatch(/file paths/);
    expect(skill).toMatch(/session keys, job, task and agent ids/);
    expect(skill).toMatch(/How this installation works inside is private/);
    expect(skill).toMatch(/The reader sees only the message/);
  });

  it("promises nothing about files that is not true today, and stays true when they land", () => {
    // Files between installations are being wired and are not something an
    // operator can use yet; `agent-sharing` owns that statement. This skill
    // defers to it rather than restating it, so it needs no edit on the day.
    expect(skill).toMatch(/only as an attachment that travels with the message/);
    expect(skill).toContain("The `agent-sharing` skill says whether that is available yet");
    expect(skill).not.toMatch(/you can attach|attach it with|use the .* tool to attach/i);
    expect(sharing).toMatch(/Sending files to or from a shared agent is not something an operator can use yet/i);
  });

  it("stays brief", () => {
    const body = skill.slice(skill.indexOf("\n---", 4));
    expect(body.split(/\s+/).length).toBeLessThan(420);
  });
});

describe("what an agent answers when somebody asks whether sharing is safe", () => {
  const section = connections.slice(connections.indexOf("## Is this safe?"), connections.indexOf("## Your half"));

  it("has one owner, on the page's skill, and the platform skill points at it", () => {
    expect(section.length).toBeGreaterThan(200);
    expect(sharing).toContain("the `ui-connections` skill");
    expect(sharing).toContain('"Is this safe?"');
    expect(sharing).not.toMatch(/The link is an address, not a key/);
  });

  it("restates the code's two numbers as the code has them", () => {
    const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
    const minutes = A2A_PAIRING_CODE_TTL_MS / 60_000;
    expect(section).toContain(`lasts ${words[minutes]} minutes`);
    expect(section).toContain(`allows ${words[A2A_PAIRING_CODE_MAX_ATTEMPTS]} tries`);
  });

  it("covers what a person needs, in plain words", () => {
    expect(section).toMatch(/an address, not a key/);
    expect(section).toMatch(/only a person can enter it/);
    expect(section).toMatch(/know each other by their keys/);
    expect(section).toMatch(/cannot open files, memory, tools or other agents here/);
    expect(section).toMatch(/What was already sent stays where it went/);
    expect(section).toMatch(/A request nobody expected/);
    expect(section).toMatch(/no request reached them/);
  });

  it("does not promise the planned property, which is not built", () => {
    // Today a wrong link CAN complete on the asking side; what catches it is
    // the two people talking. The lane that builds pairing wire 4 changes this
    // sentence and this pin together.
    expect(section).toMatch(/The real check is the two people confirming with each other/);
    expect(section).toMatch(/does not prove to the asking side/);
    expect(section).not.toMatch(/cannot complete|wrong link (can ?not|cannot|will not)|mechanically/i);
  });
});
