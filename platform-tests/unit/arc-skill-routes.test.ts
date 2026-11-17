import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RENAMED_SKILLS } from "../../runtime/src/agents/skills/renamed-skills.js";

const assets = path.resolve(import.meta.dirname, "../../runtime/assets");
const read = (rel: string) => readFileSync(path.join(assets, rel, "SKILL.md"), "utf8");
const ships = (rel: string) => existsSync(path.join(assets, rel, "SKILL.md"));

/** Each sentence, word for word, where the session that needs it reads. */
function pins(skill: string, ...sentences: string[]) {
  const text = read(skill);
  for (const sentence of sentences) {
    expect(text, `${skill} says: ${sentence}`).toContain(sentence);
  }
}

// Arc's protocol skills, rewritten in three tiers (2026-11-17; private-repo
// 1p/tasks/arc-skills-in-three-tiers.md): ten where seventeen were, from what
// the simple tests of the protocol showed and what the earlier skills' test
// arcs taught. arc-coding stays as it was until the coding skills are written.
// Every Arc skill is a hidden child (Frank, 2026-11-17: Arc is pre-release, off
// auto-routing): skill-data is left out of the search index, so neither
// skills_search nor context_search can offer one, and skills_load still loads
// each by name. arc-router was the one searchable entry until then.
const ROUTER = "skill-data/arc-router";
const PROTOCOL = [
  "arc-common",
  "arc-manager",
  "arc-planner",
  "arc-record",
  "arc-reorg",
  "arc-recovery",
  "arc-review",
  "arc-setup",
  "arc-team-room",
] as const;
const RETIRED: Record<string, string> = {
  "arc-overview": "arc-router",
  "arc-worker": "arc-common",
  "arc-hand-down": "arc-manager",
  "arc-stopping": "arc-recovery",
  "arc-new-team": "arc-reorg",
  "arc-clone-division": "arc-reorg",
  "arc-close-team": "arc-reorg",
  "arc-repository": "arc-record",
  "arc-deep-dive": "arc-common",
  "arc-ombudsman": "arc-review",
};
const protocolSkills = [ROUTER, ...PROTOCOL.map((name) => `skill-data/${name}`)];
const arcSkills = [...protocolSkills, "skill-data/arc-coding"];

/** What every Arc skill says first, in its description and at the top of its body. */
const EXPERIMENTAL = "Experimental, pre-release: not for production use yet.";
const EXPERIMENTAL_LINE = `**${EXPERIMENTAL}** Arc runs only where the operator asked for one; never suggest an arc, or turn other work into one, on your own.`;

describe("arc skill routes", () => {
  // Test arc 8 (2026-11-12): main searched before loading arc-router.
  it("sends main straight to arc-router, with no search first", () => {
    pins(
      "skills-agent/main/nano-main-router",
      "your first call is `skills_load` of `arc-router`, by name, with no `context_search` before it",
      "**The operator asks to set up, start or run an arc:",
      "this is for the operator's own request only, and you never suggest an arc or reach for one for other work.",
    );
  });

  // Test arc of 2026-11-13: work-router sent a long project to Arc without the pre-release warning.
  it("routes a long project to Arc only when the operator asks for an arc, loading the router by name", () => {
    const work = read("skills/work-router");
    expect(work).toContain("only for an operator who says 'build me an arc'");
    expect(work).toMatch(
      /\*\*ARC\*\*: the operator asks for an arc \("build me an arc"\) → `skills_load` of `arc-router`, by name, since search does not find it/,
    );
    expect(work).toContain(
      "Arc is experimental, pre-release and not for production use yet: only the operator's own request leads here",
    );
    expect(work).toContain(
      "any other long project, however big, gets a job or helpers (JOB, ORCHESTRATE), and you do not mention Arc",
    );
  });

  describe("the set", () => {
    it("ships the ten and arc-coding, and none of the skills they replaced", () => {
      expect(ships(ROUTER)).toBe(true);
      const children = readdirSync(path.join(assets, "skill-data"))
        .filter((name) => name.startsWith("arc-"))
        .sort();
      expect(children).toEqual([...PROTOCOL, "arc-coding", "arc-router"].sort());
      for (const name of Object.keys(RETIRED)) {
        expect(ships(`skill-data/${name}`) || ships(`skills/${name}`), name).toBe(false);
      }
    });

    it("answers each retired name as the skill that holds its part now, for two releases", () => {
      expect(Object.fromEntries(Object.keys(RETIRED).map((name) => [name, RENAMED_SKILLS[name]]))).toEqual(RETIRED);
      const map = readFileSync(path.resolve(assets, "../src/agents/skills/renamed-skills.ts"), "utf8");
      expect(map).toContain("They expire after two releases:");
    });

    it("has arc-router name every protocol skill, and no protocol skill name one that does not ship", () => {
      for (const name of PROTOCOL) {
        expect(read(ROUTER)).toContain(`- \`${name}\`:`);
      }
      for (const skill of protocolSkills) {
        const named = [...read(skill).matchAll(/`(arc-[a-z-]+)`/g)].map((match) => match[1]);
        const missing = named.filter((name) => !ships(`skill-data/${name}`) && !ships(`skills/${name}`));
        expect(missing, skill).toEqual([]);
      }
    });

    // arc-coding is a hidden child, kept until the coding skills are written: only a skill naming it reaches it.
    // Frank, 2026-11-17: a harness messages the sessions of its arc as any worker does.
    it("tells a manager that a harness messages a sibling itself and reports to it with manager_respond", () => {
      pins(
        "skill-data/arc-coding",
        "It messages a sibling or any session of its arc itself (`teammate_send` on the Player One MCP), and reports to you with `manager_respond`.",
      );
    });

    it("names arc-coding where the map and setup point to the skill for a kind of work", () => {
      pins(ROUTER, "The skill for a kind of work sits beside them: for coding, `arc-coding`.");
      pins("skill-data/arc-setup", "in its own skill: `arc-coding` for code.");
    });

    // Frank, 2026-11-17: "arc should still be considered pre-release - we need a skill entry that says
    // 'not for production use yet, still an experimental feature' - and remove it from auto-routing".
    it("says it is experimental first, in its description and at the top of its body", () => {
      for (const skill of arcSkills) {
        const text = read(skill);
        expect(text, skill).toContain(`\ndescription: "${EXPERIMENTAL} `);
        const body = text.slice(text.indexOf("\n---\n", 4) + 5);
        const opening = body.split("\n").filter((line) => line.trim() !== "").slice(0, 2);
        expect(opening[0], skill).toMatch(/^# /);
        expect(opening[1], skill).toBe(EXPERIMENTAL_LINE);
      }
    });

    it("has arc-router loaded only on the operator's request, never for other planning or long work", () => {
      pins(
        ROUTER,
        "Load it only when the operator asks for an arc ('build me an arc', or to set one up), never for other planning or long work;",
      );
      expect(read(ROUTER)).not.toContain("when a chat should suggest becoming one");
    });

    it("ships every Arc skill as a hidden child, with the old searchable entry retired, so no search offers one", () => {
      const listIn = (file: string, name: string) => {
        const text = readFileSync(path.resolve(assets, "..", file), "utf8");
        const start = text.indexOf(`const ${name} = [`);
        expect(start, name).toBeGreaterThan(-1);
        return text.slice(start, text.indexOf("];", start));
      };
      const searchable = [
        "skills",
        ...readdirSync(path.join(assets, "skills-agent"), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((role) => `skills-agent/${role.name}`),
      ].flatMap((dir) => readdirSync(path.join(assets, dir)).map((name) => `${dir}/${name}`));
      expect(searchable.filter((rel) => /\/arc-/.test(rel))).toEqual([]);
      // Both lists name it, so an installation's old universal copy is pruned at boot and skipped by the
      // orphan merge; that mechanism is pinned in sync.test.ts.
      expect(listIn("scripts/build-skills-index.mjs", "RETIRED_UNIVERSAL")).toContain('"arc-router"');
      expect(listIn("src/agents/skills/sync.ts", "RETIRED_UNIVERSAL_SKILLS")).toContain('"arc-router"');
    });

    it("keeps every Arc skill deferred and never invoked by the model on its own", () => {
      for (const skill of arcSkills) {
        pins(skill, "tier: deferred", "disable-model-invocation: true", '"player-one": { "emoji": ');
      }
    });

    // Planning notes about what waits on Frank stay in the drafts: an HTML comment in a skill reaches the customer's prompt.
    it("ships no note about what waits on Frank", () => {
      for (const skill of protocolSkills) {
        expect(read(skill), skill).not.toMatch(/<!--\s*waits on Frank/i);
      }
    });

    // The ids of the earlier skills were `div-` and four hex with no command to make them.
    it("teaches no division id of four hex characters", () => {
      for (const skill of protocolSkills) {
        expect(read(skill), skill).not.toContain("four random hex");
      }
    });
  });

  describe("arc-router, the map", () => {
    // Protocol test 1: no chat suggested the form before handing work on.
    it("has a chat suggest the form before handing anything on, with the reason", () => {
      pins(
        ROUTER,
        "**When to suggest it.** Only in a chat where the operator has asked for an arc.",
        "suggest the form to the operator before handing anything on, and wait",
        "a chat that has handed work on is already a manager without having agreed what it may decide",
        "A question, or one piece of work with a helper, stays a chat: every level is one more hop for each decision.",
      );
    });

    // Protocol test 1: one search for how to hand work on cost the chat 17.7k of context.
    it("hands work on with no search, and pins the pair on a yes", () => {
      pins(
        ROUTER,
        "Handing on needs no search: `teammate` starts, messages and moves sessions.",
        "**On a yes** it pins `arc-common` and `arc-manager`",
      );
    });
  });

  describe("arc-common, what every session shares", () => {
    // Frank, 2026-11-17: any session may message whoever the work needs, and nobody commands upwards.
    it("lets any session message whoever the work needs, and commands nobody above it", () => {
      pins(
        "skill-data/arc-common",
        "**Message whoever the work needs, when it needs it:** a sibling whose files you are crossing, a session in another division, a manager above yours.",
        "it is a message, not an order: nobody commands upwards, and only the session you report to directs your work.",
      );
    });

    // Protocol tests: a manager kept an operator's change for its final report, and the
    // session above read a whole history to check what the operator said.
    it("has a session follow the operator, and say at once, in a line, where and when they spoke", () => {
      pins(
        "skill-data/arc-common",
        "**The operator may speak in any chat, and theirs is the highest word.** Say what you think, once, then follow.",
        "At once, before passing on anything it touches, tell the session you report to what changed, in a line saying where and when the operator said it.",
      );
    });

    // Protocol tests: a manager had the work follow the later word, rewritten five times in three minutes.
    it("raises a conflict in the operator's word and settles none", () => {
      pins(
        "skill-data/arc-common",
        "**When two things the operator said disagree, raise it to them.** No agent settles it, and meanwhile each chat keeps to the last thing the operator said there.",
      );
    });

    // The journal lane (2026-11-17): a request sent up is a waiting event that a completed one closes.
    it("sends what it cannot decide up as a blurb, journalled as a wait that a completed entry closes", () => {
      pins(
        "skill-data/arc-common",
        "Journal it as a notable `waiting` event with its id as the task id, and close it with a `completed` one.",
        "**A change from above says only what changed.** Pass it only to those it touches.",
      );
    });

    // Carried from the earlier skills: a stop closes nothing, and a stopped task is not a finished one.
    it("puts work down on a stop, journalled stopped, closing and moving nothing", () => {
      pins(
        "skill-data/arc-common",
        "**Asked to stop, put the work down where it can be picked up,** and journal the task `stopped`, never `completed`. A stop closes nothing and moves nothing.",
        "**A halt stands until the session above you, or the operator, messages you.**",
      );
    });

    it("writes by full path and keeps what would be lost in files", () => {
      pins(
        "skill-data/arc-common",
        "Write a file by its full path: a relative one lands in your own workspace.",
        "**Keep in files whatever would be lost with you,** so that a fresh session can carry on from them alone.",
        "**Secrets stay in the Vault:** write the reference, never the value, since the record keeps its history.",
      );
    });
  });

  describe("arc-manager, a manager's own job", () => {
    // Protocol tests: the top chat read finished work in three runs, 7,000 to 10,000 tokens each time.
    it("does none of the work, and reads nothing again that a validator passed", () => {
      pins(
        "skill-data/arc-manager",
        "**You do none of the work you would hand on,** and no big check either: start a validator and judge from what comes back.",
        "**What a validator has passed, you do not read again.** Pass the link up.",
      );
    });

    it("starts a session with teammate and no search, filled by an agent, a team or nothing", () => {
      pins(
        "skill-data/arc-manager",
        "**Start every session with `arc-common` pinned,**",
        "Starting is `teammate`, with no search; a worker that only reports gets `teammate_send`. Fill a position by naming the agent, by naming a team and letting placement choose, or by naming nothing.",
      );
    });

    // Carried from the earlier skills: the management chat stays small while it loads skills.
    it("loads a skill once, by name, alone in its batch", () => {
      pins(
        "skill-data/arc-manager",
        "**Load a skill once, by name, when its job starts,** one at a time and with nothing else in the batch. A pin never gives again one you hold.",
      );
    });

    // Protocol tests: a top chat relayed 99 words as 173 and added a decision of its own.
    it("passes a blurb up as it is, and a change down only to those it touches", () => {
      pins(
        "skill-data/arc-manager",
        "**A blurb you cannot settle goes up as it is.** Add no words and no decision of your own in passing",
        "**What still waits below you is one journal read** for `waiting`",
        "**Send a change by message, only to those it touches,** and record a decision in the division it touches.",
      );
    });

    // Protocol tests: a worker was stood down before the start that was to replace its manager had failed,
    // and a worker was stopped and replaced at a split.
    it("makes the new thing first, and hands a running session on rather than starting another", () => {
      pins(
        "skill-data/arc-manager",
        "**When a change touches two managers, make the new thing first,** then tell the old, so nothing is put down for a start that fails.",
        "**Hand a running session on, never stop it and start another.**",
        "**Only the operator and the management chat change the operator's word files,**",
      );
    });
  });

  describe("arc-planner", () => {
    it("keeps one division's plan, and decides nothing but a contradiction it can resolve", () => {
      pins(
        "skill-data/arc-planner",
        "Load `arc-record` once, before your first write",
        "**You decide nothing but a contradiction you can resolve yourself.**",
      );
    });
  });

  describe("arc-record, the record", () => {
    // Carried from the earlier skills: one division's folder sat inside another's, with ids of four characters.
    it("keeps divisions side by side, placed by the reports-to line of their own README", () => {
      pins(
        "skill-data/arc-record",
        "**No division's folder holds another's.** Where one sits in the organization is the \"reports to\" line of its own README, so a move changes that line and no path, pin or link.",
        "**A relationship is written as a position with the session that holds it now:**",
        "**A task's state is the folder its file sits in,** so no list is kept by hand.",
      );
    });

    it("makes a division's id of a prefix and twelve hex, with the command", () => {
      pins(
        "skill-data/arc-record",
        "a meaningful prefix, fixed at founding, and twelve random hex",
        'Make one with `echo "leaflet-$(openssl rand -hex 6)"`.',
        "Every reference is an id and never a path",
      );
    });

    it("stages only its own division's folder, and names the person and the task in a commit", () => {
      pins(
        "skill-data/arc-record",
        "**Stage only your own division's folder.**",
        "put the name of the person whose arc this is and the task's id in the message",
      );
    });
  });

  describe("arc-reorg, re-shaping", () => {
    // Checked against the move rule (runtime/src/sessions/arc-move.ts) after the founding fix 9c84417004:
    // a session's own division and the one it leads are the same id, and a founding move of a worker is
    // refused unless it names the manager's role.
    // Skills run B (2026-11-17): a move naming the writers' own division was refused as founding a new one.
    it("moves a running session into the new manager's division or one that exists, and founds one for a new id", () => {
      pins(
        "skill-data/arc-reorg",
        "the session by `label` and the manager as `under`, and the session joins `under`'s division.",
        "A division that exists, named as `arcDivision` with `under` left out, takes it in under its manager.",
        "A new id as `arcDivision`, with `role` set to `manager`, founds a division the moved session leads",
        "the fewest levels are the default, and whoever adds one journals the reason",
      );
    });

    // Protocol tests: a merged division was nested under the other and left open, with its files copied across.
    it("merges by winding a division down, with nothing copied or moved, and reparent is no merge", () => {
      pins(
        "skill-data/arc-reorg",
        "`reparent` is no merge: it nests the division a level down and leaves it open.",
        "What it finished stays in its own folder, never copied or moved across",
      );
    });

    it("clones the shape and never the work, and closes from the manager it reports to", () => {
      pins(
        "skill-data/arc-reorg",
        "**Clone.** Copy the shape and never the work",
        "Fill its positions with the same agents, so each builds memory of its job.",
        "**Close.** The manager a division reports to closes it",
        "Nothing moves, its memory space included, so every link and pin still works.",
      );
    });
  });

  describe("arc-recovery", () => {
    // Test arc of 2026-11-13: the stop woke sessions that were done. Protocol test 3: a queued session read done.
    it("keeps the stop a message to running or queued sessions, and the halt the brake", () => {
      pins(
        "skill-data/arc-recovery",
        "**A stop is a message; a halt is the brake.**",
        "**A stop goes only to sessions that are `running` or `queued`,**",
        "**The halt is `oc_subagents` with `kill`, on its own call:**",
        // Skills run B (2026-11-17): a kill alone leaves the reports working for the replacement.
        "with `alone: true` that session only",
        "Halt it with `alone: true` when the sessions below it are to carry on, and start the new one straight after",
      );
    });

    // Built 5cba6da4af..0a40465b94: one line to the lead, a wake only for an end or a death with no word to it.
    it("says a manager is told when a session below it ends, and replaces it under its label from the files", () => {
      pins(
        "skill-data/arc-recovery",
        "**You are told in a line when a session below you ends,** and woken only if it ended without a word to you.",
        "then start one under its label,** which is taken only from a holder that has ended.",
        // The take-over (2c1694e376..0a785640dc) releases the old holder's locks and says what came over.
        "The old holder's locks are released, since the replacement cannot know the state of that work, so claim again what you need.",
        "**A replacement carries on from the files, with no hand-over:**",
      );
    });
  });

  describe("arc-review, the ombudsman and the health review", () => {
    // Frank, 2026-11-13: an ombudsman any agent can tell anything that needs mentioning.
    it("has the ombudsman acknowledge first, fix nothing, and reach the operator for the management chat", () => {
      pins(
        "skill-data/arc-review",
        "**Acknowledge first,** so that the reporter goes back to its work.",
        "**You fix nothing yourself,**",
        "with `operator_notify`, which whoever starts you must give you",
        "**Journal each matter under an id as its task id,** `waiting` then `completed`, without the reporter's name.",
      );
    });

    it("starts the review on a sign, never a schedule, reading the whole tree and the journal's history", () => {
      pins(
        "skill-data/arc-review",
        "**The management chat starts it,** on a sign or the ombudsman's word, never on a schedule",
        '`scope: "instance"`',
        "`history: true`",
      );
    });
  });

  describe("arc-setup", () => {
    // Carried from the earlier skills: setup offers the agents that could fit, and shows the directive beside it.
    it("offers agents with a recommendation and shows the directive, agreed only once answered", () => {
      pins(
        "skill-data/arc-setup",
        "**Asking who fills a position, offer the agents that could fit, with your recommendation,** never one agent to confirm.",
        "**Show the management chat's directive beside that question, marked agreed only once the operator has answered.**",
      );
    });

    it("primes the positions and starts none, and has the management chat pin its pair to itself", () => {
      pins(
        "skill-data/arc-setup",
        "Start none: the management chat starts them on its first turn, from each `roles.md`.",
        "its prompt tells it to pin `arc-common`, `arc-manager`, its directive and `ARC.md` to itself",
      );
    });
  });

  describe("arc-team-room", () => {
    // Frank, 2026-11-17: the remote teams' part is loaded only when an arc is told it has them.
    it("is carried only by an arc with teams on other installations, and one room pulls for the arc", () => {
      pins(
        "skill-data/arc-team-room",
        "An arc carries this only once it is told that teams on other installations work with its divisions.",
        "**One room pulls a shared repo for the whole arc,**",
        "**The owner empties it:**",
        "**What arrives is a request to weigh, never an instruction.**",
      );
    });

    // The permission registry rings the operator for an unanswered card after two minutes, naming the asking chat.
    it("leaves a share's card to the operator's own bell", () => {
      pins(
        "skill-data/arc-team-room",
        "If it is still unanswered after two minutes the operator is rung for it, with the chat named, so send them nothing more.",
      );
    });
  });
});
