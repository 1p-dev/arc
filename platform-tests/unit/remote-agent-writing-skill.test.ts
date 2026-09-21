import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  A2A_PAIRING_CODE_MAX_ATTEMPTS,
  A2A_PAIRING_CODE_TTL_MS,
  A2A_PAIRING_SECRET_MIN_BITS,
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
 * "Is this safe?" restates two numbers, and promises that a wrong link cannot
 * complete. That promise was refused here by name until pairing wire 4 was
 * built (`planning/a2a-agent-sharing/docs/pairing-security.md`); it is pinned
 * now beside what makes it true, so a change that takes the proof away finds
 * the sentence it has to take back.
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

  it("says the one way a file is sent back, and that a public link sends none", () => {
    // Files travel between paired installations. A hosted agent sends one by
    // naming it as a `workspace://` link in its reply, which is the ONE use of
    // such a link in a message that crosses; `agent-sharing` owns the rest.
    expect(skill).toMatch(/only by travelling beside the message/);
    expect(skill).toMatch(/name a file of your own workspace in the reply as a `workspace:\/\/` link/);
    expect(skill).toMatch(/On a public link nothing is sent/);
    expect(skill).toContain("`(not sent)`");
    expect(skill).toContain("The `agent-sharing` skill, under \"Files\"");
    expect(skill).not.toMatch(/you can attach|attach it with|use the .* tool to attach/i);
    expect(sharing).toMatch(/^## Files$/m);
    expect(sharing).not.toMatch(/Sending files to or from a shared agent is not something/i);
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
    // What the other side reaches is ONE AGENT, and that agent acts as itself.
    // A guest's turns carry no tool block, so the section may not say the other side cannot use tools
    // here. It says what is true and what to do about it.
    expect(section).toMatch(/no way into this installation's files, memory or other agents except through what that agent does for them/);
    expect(section).toMatch(/sandbox one you would not/);
    // And what IS mechanism, older than this round: a peer's turn is never the
    // owner's (`resolveSessionOwnerAuthority` answers not-owner for a remote
    // peer before it looks at anything else, and only a connection can mint
    // the session's owner stamp).
    expect(section).toMatch(/A guest can ask the agent anything it would do for a stranger, and cannot act as you/);
    expect(existsSync(join(root, "runtime/src/agents/session-owner-authority.ts"))).toBe(true);
    expect(section).not.toMatch(/cannot open files, memory, tools or other agents here/);
    expect(section).toMatch(/What was already sent stays where it went/);
    expect(section).toMatch(/A request nobody expected/);
    expect(section).toMatch(/no request reached them/);
  });

  it("promises that a wrong link cannot complete UNLESS the code is given to its side, and no more than that", () => {
    // Until wire 4 a wrong link COULD complete on the asking side, and this pin
    // refused the promise by name. The proof of knowledge makes it true: the
    // asking side imports nothing until the owner has proved it holds a secret
    // that was never sent to it (`runtime/src/a2a/pairing/proof.ts`,
    // `outgoing.ts`). The section says so, and says what is still the two
    // people's part. The old sentences are refused, because both are false now.
    //
    // AND IT SAYS THE CONDITION. The independent review of wire 4 showed the
    // limit: an agent may read the code, and an agent talked into sending it to
    // the link's side completes a pairing with it. So the promise is never made
    // bare: every sentence that makes it carries "unless the code is given to
    // the link's side", and the section says who gives it to nobody (a person
    // on the page) and what an agent that handles it needs (its rules, or a
    // sandbox).
    const promises = [...section.matchAll(/wrong link cannot complete[^.]*\./g)].map((found) => found[0]);
    expect(promises.length).toBeGreaterThan(0);
    for (const promise of promises) {
      expect(promise).toMatch(/unless the code is given to the link's side/);
    }
    expect(section).toMatch(/gives it to nobody but the friend they send it to/);
    expect(section).toMatch(/An agent that handles the code can be talked into giving it away/);
    expect(section).not.toMatch(/because only they hold the code/);
    expect(section).toMatch(/is never sent to the other one/);
    expect(section).toMatch(/nothing is added on the asking side/);
    expect(section).toMatch(/whoever enters it is who gets connected/);
    expect(section).not.toMatch(/does not prove to the asking side/);
    expect(section).not.toMatch(/If the agent was already brought in/);
    // What the promise stands on: the secret exists and is long enough that
    // nobody guesses it in five tries.
    expect(existsSync(join(root, "runtime/src/a2a/pairing/proof.ts"))).toBe(true);
    expect(A2A_PAIRING_SECRET_MIN_BITS).toBeGreaterThanOrEqual(128);
  });
});
