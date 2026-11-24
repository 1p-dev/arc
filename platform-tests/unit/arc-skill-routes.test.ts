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
// arcs taught, then given their final sweep the same day (memory is the game, a
// division may have several managers, any session messages whoever the work
// needs) with arc-harness new, for a harness. arc-coding is revised for a harness
// that runs its own team, and waits for the coding skills for the rest.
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
  "arc-record-keeper",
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
const HARNESS = "skill-data/arc-harness";
const arcSkills = [...protocolSkills, "skill-data/arc-coding", HARNESS];

/** What every Arc skill says first, in its description and at the top of its body. */
const EXPERIMENTAL = "Experimental, pre-release: not for production use yet.";
const EXPERIMENTAL_LINE = `**${EXPERIMENTAL}** An arc is made only where the operator asked for one; never suggest one, or turn other work into one, on your own.`;
// A harness is already inside an arc and starts none, so its page carries the first sentence alone.
const HARNESS_EXPERIMENTAL_LINE = `**${EXPERIMENTAL}**`;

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
    it("ships the eleven, arc-coding and arc-harness, and none of the skills they replaced", () => {
      expect(ships(ROUTER)).toBe(true);
      const children = readdirSync(path.join(assets, "skill-data"))
        .filter((name) => name.startsWith("arc-"))
        .sort();
      expect(children).toEqual([...PROTOCOL, "arc-coding", "arc-harness", "arc-router"].sort());
      for (const name of Object.keys(RETIRED)) {
        expect(ships(`skill-data/${name}`) || ships(`skills/${name}`), name).toBe(false);
      }
    });

    it("answers each retired name as the skill that holds its part now, for two releases", () => {
      expect(Object.fromEntries(Object.keys(RETIRED).map((name) => [name, RENAMED_SKILLS[name]]))).toEqual(RETIRED);
      const map = readFileSync(path.resolve(assets, "../src/agents/skills/renamed-skills.ts"), "utf8");
      expect(map).toContain("They expire after two releases:");
    });

    it("has arc-router name every protocol skill and arc-harness, and no Arc skill name one that does not ship", () => {
      for (const name of [...PROTOCOL, "arc-harness"]) {
        expect(read(ROUTER)).toContain(`- \`${name}\`:`);
      }
      for (const skill of arcSkills) {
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
        "out, a report to you when it needs one (`manager_respond`), and its journal",
        "it messages a sibling or any session of its arc itself (`teammate` on the Player One MCP)",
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
        const opening = body
          .split("\n")
          .filter((line) => line.trim() !== "")
          .slice(0, 2);
        expect(opening[0], skill).toMatch(/^# /);
        expect(opening[1], skill).toBe(skill === HARNESS ? HARNESS_EXPERIMENTAL_LINE : EXPERIMENTAL_LINE);
      }
    });

    it("has arc-router loaded only on the operator's request, never for other planning or long work", () => {
      pins(
        ROUTER,
        "Load it only when the operator asks for an arc ('build me an arc', or to set one up), never for other planning or long work.",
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
      for (const skill of arcSkills) {
        expect(read(skill), skill).not.toMatch(/<!--\s*waits on Frank/i);
      }
    });

    // The ids of the earlier skills were `div-` and four hex with no command to make them.
    it("teaches no division id of four hex characters", () => {
      for (const skill of arcSkills) {
        expect(read(skill), skill).not.toContain("four random hex");
      }
    });
  });

  describe("arc-router, the map", () => {
    // Protocol test 1: no chat suggested the form before handing work on.
    it("has a chat suggest the form before handing anything on, with the reason", () => {
      pins(
        ROUTER,
        "**Once the operator has asked for an arc.** Nothing suggests one before that.",
        "suggest the form to the operator before handing anything on, and wait",
        "a chat that has handed work on is already a manager without having agreed what it may decide",
        "A question stays a chat, and one piece of work with a helper (`delegate`) stays a chat: every level is one more hop for each decision.",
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

    // The final sweep (Frank, 2026-11-17): memory is the game, and what must stay on task gets a division.
    it("says the game is memory, and that a manager handling too much gets another manager beside it", () => {
      pins(
        ROUTER,
        "## The game is memory",
        "So whatever must stay on task gets a division of its own, with a manager whose whole context is that part; a manager handling too many things breaks down, and gets another manager beside it",
        "**A division** is the unit: a purpose, its roles and one or more managers. The manager above it is its main manager.",
      );
    });
  });

  describe("arc-common, what every session shares", () => {
    // Frank, 2026-11-17: any session may message whoever the work needs, and nobody commands upwards.
    it("lets any session message whoever the work needs, and commands nobody above it", () => {
      pins(
        "skill-data/arc-common",
        "**Message whoever the work needs, when it needs it:** a sibling whose files you are crossing, a session in another division, a manager above yours, as teammates do in Claude Code.",
        "Settle what two of you can settle between you, and tell the session you report to in a line when it changes a plan.",
        // The operator, 2026-11-19: whoever asks briefs the owner first-hand, so a task may come from outside a session's own chain.
        "A message shows who sent it and where they sit, and it is a message, not an order: nobody commands upwards, and a task comes to you from a manager or from a session the operator is speaking in, never from a peer on its own account.",
      );
    });

    // The final sweep: context is short-term memory, and what must last is in files.
    it("tells every session its context is short-term memory and the record its long-term", () => {
      pins(
        "skill-data/arc-common",
        "Its game is memory. Your context is short-term memory: it fills, it is cut back at each compaction, and as it fills you drift from what you were for.",
        "Whatever must last goes into long-term memory: the record, the memory spaces, and your pins, which come back after every compaction.",
      );
    });

    // Protocol tests: a manager kept an operator's change for its final report, and the
    // session above read a whole history to check what the operator said.
    it("has a session follow the operator, and say at once, in a line, where and when they spoke", () => {
      pins(
        "skill-data/arc-common",
        "**The operator may speak in any chat, and theirs is the highest word.** Say what you think, once, then follow.",
        "At once, before passing on anything it touches, tell the session you report to what changed, in a line saying where and when the operator said it, since the session above cannot see your chat.",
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
        "when it or the operator's word changes you are told what changed: hold your work against that at once, since your pinned copy catches up only at your next compaction.",
      );
    });

    // Carried from the earlier skills: a stop closes nothing, and a stopped task is not a finished one.
    it("puts work down on a stop, journalled stopped, closing and moving nothing", () => {
      pins(
        "skill-data/arc-common",
        "- [ ] The journal says `stopped`, never `completed`: a stop closes nothing and moves nothing",
        "**A halt stands until the session you report to, or the operator, messages you.**",
      );
    });

    it("writes by full path and keeps what would be lost in files", () => {
      pins(
        "skill-data/arc-common",
        "Write a file by its full path: a relative one lands in your own workspace.",
        "**Keep in files whatever would be lost with you,** as you go, so that a fresh session can carry on from them alone and a compaction at any moment loses nothing.",
        "**Secrets stay in the Vault:** write the reference, never the value, since the record keeps its history.",
      );
    });

    // Carried from the earlier skills: a session loads a skill once, and a long read goes to a helper.
    it("loads a skill once, by name, and sends a long read to a helper", () => {
      pins(
        "skill-data/arc-common",
        "**Load a skill once, by name, when its job starts,** one at a time, never one you already hold, and send a long read or research to a helper that brings back a short answer",
      );
    });

    it("lets anyone tell the ombudsman anything about how the arc is run, past their manager", () => {
      pins(
        "skill-data/arc-common",
        "**Anything about how the arc is run can go to its ombudsman,** at any time, past your manager and without anyone's leave, up to whistleblowing.",
      );
    });
  });

  describe("arc-manager, a manager's own job", () => {
    // The final sweep: whatever must stay on task gets a division, and an overloaded manager asks for another.
    it("gives what must stay on task a division, and an overloaded manager another manager beside it", () => {
      pins(
        "skill-data/arc-manager",
        "**Whatever must stay on task gets a division of its own.**",
        "it gives the division another manager, and you hand part of the work over with its record.",
        "Another manager is the fix, never a fuller context.",
        "**A division may have several managers,** each with a share of the work, reporting to the manager above, its main manager.",
      );
    });

    // Protocol tests: the top chat read finished work in three runs, 7,000 to 10,000 tokens each time.
    it("does none of the work, and reads nothing again that a validator passed", () => {
      pins(
        "skill-data/arc-manager",
        "So you do none of the work you would hand on, and no big check either: start a validator and judge from what it reports.",
        "What a validator has passed you do not read again; pass the link up.",
      );
    });

    // Frank, 2026-11-17: a micro change is allowed in the management chat, but ill-advised.
    it("lets a manager make a micro change itself, and advises the management chat against it", () => {
      pins(
        "skill-data/arc-manager",
        "**A micro change that affects nothing else (a value, a typo, one simple line) you may make yourself; everything else goes to a worker, or to the manager whose part it is.**",
        "In the management chat even a micro change is ill-advised: its context is the one the whole arc leans on.",
      );
    });

    // Frank, 2026-11-20: a manager's note in the division's folder put session ids and local paths into git.
    it("keeps a manager's working note in its own space, never in a repo", () => {
      pins(
        "skill-data/arc-manager",
        "It is `note.md` in your own space, `work/<label>/`, and never in a repo",
        "- [ ] A note of yours still in a division's folder moved to your space, pinned there, and removed from the repo",
      );
    });

    // Protocol test 1: one search for how to hand work on cost the chat 17.7k of context.
    it("starts a session with teammate and no search, filled by an agent, a team or nothing", () => {
      pins(
        "skill-data/arc-manager",
        "- [ ] Started with `teammate`, with no search, its model and effort set on purpose; a worker that only reports given `teammate_send`; a harness, which takes no pins, given simple instructions naming what it reads first (its first prompt sends it to `arc-harness`)",
        "- [ ] Its position: a label in its division's `roles.md`, and the agent named, a team named, or neither, for placement to choose",
      );
    });

    // Protocol tests: a top chat relayed 99 words as 173 and added a decision of its own.
    it("passes a blurb up as it is, and a change down only to those it touches", () => {
      pins(
        "skill-data/arc-manager",
        "**A blurb you cannot settle goes up as it is:** it arrived finished, so add at most your own view and its urgency in a line, never a rewrite and no decision in passing.",
        "**What still waits below you is one journal read** for `waiting`: each task's latest entry.",
        "Send down only what it changes, by message in the same turn, to the live sessions it touches.",
        "**A decision is filed in the one division it binds, else at the level it was made, and sent only to the divisions it touches.**",
      );
    });

    // Review of 23 Nov 2026: the operator's rules reached no session, since a changed word file was told to nobody
    // and a pinned copy refreshes only at compaction; decisions sat in one list nobody read; pins and models drifted.
    it("sends a changed word file down at once, puts each decision where its readers are, and checks pins and model", () => {
      pins(
        "skill-data/arc-manager",
        "A changed word file of the operator's goes the same way, with the time, from the management chat to every live manager.",
        "After the start you add or remove none of a session's pins, but swap one you set for its replacement when the file moves or the session asks.",
        "It puts each decision of the operator's, in the same turn, where its readers meet it: a word file if it binds a role, else the manager of the division it binds. A list of decisions it keeps only says where each went.",
        '- [ ] Your model and pins against the model plan and the "Pinned" line above, a difference told to the session above',
      );
      pins(
        "skill-data/arc-review",
        "- [ ] Each live manager's model and pins, against the model plan and `arc-manager`'s start checklist",
      );
      pins(
        "skill-data/arc-record",
        "each repo's one clone, which every pin points into,",
        "never a second copy;",
        "in the one division it binds, else at the level it was made,",
      );
      pins(HARNESS, "reading in full each file it tells you to read, and again when your manager says one changed");
    });

    // Protocol tests: a worker was stood down before the start that was to replace its manager had failed.
    it("makes the new thing first, and keeps the operator's word files to the operator and the main chat", () => {
      pins(
        "skill-data/arc-manager",
        "**When a change touches two managers, make the new thing first,** then tell the old, so nothing is put down for a start that fails.",
        "**Only the operator and the management chat change the operator's word files,**",
      );
    });

    // The final sweep: which lock, and when, is the manager's to say, in the directives and briefs it writes.
    it("says which lock a session takes and when, in its directives and briefs", () => {
      pins(
        "skill-data/arc-manager",
        "**Shared things are locked, and which lock and when is yours to say,** in the directives and briefs you write: an agent takes no lock it was not told about",
      );
    });
  });

  // The operator, 2026-11-19: the first real arc passed every small step through the chain of managers, with a
  // task file, a brief, a check and a report for each. The unit of work is a whole outcome with one owner.
  describe("how work moves: a task is a whole outcome with one owner", () => {
    it("tells every session what a task is, that the chain is for decisions, and that small is the default", () => {
      pins(
        "skill-data/arc-common",
        "The unit of work is a task: a whole outcome with one owner.",
        "**One session owns a task from understanding it to finishing it.**",
        "**Steps are the owner's own.**",
        "**The chain of managers is for decisions.**",
        "**Small is the default, and the paperwork follows the size.**",
        "**Whoever asks finds the owner, briefs it first-hand and keeps the deadline.**",
        "The operator may ask in any session, and that session is then whoever asks.",
        "These are examples and not the full list, and their details mean nothing.",
        "Nothing is written down or filed: two sessions, and the journal has it.",
        "**A harness is not a worker.**",
      );
    });

    it("gives a manager one look before the start and one confirm at the end, and never the brief", () => {
      pins(
        "skill-data/arc-manager",
        "The brief is not yours to carry: whoever asked gives it first-hand.",
        "**One look before a medium task starts, for clashes only,**",
        "**One confirm at the end, against the written outcome,**",
        "where your directive asks for more, it wins.",
      );
    });

    it("has the record keeper join at the end, file the original, and never judge the work", () => {
      pins(
        "skill-data/arc-record-keeper",
        "You join at the end. Nothing waits on you, and you do nothing between.",
        "**File the original, never a retelling.**",
        "**A task gets one file, in one place, for life.**",
        "A small task files nothing and never reaches you.",
        "You never plan, shape a task, judge the work or decide.",
      );
      pins("skill-data/arc-reorg", "- [ ] Its record keeper started in the division, after its manager,");
    });
    // Test arc 11 (2026-11-19, a small and a medium task run on these skills): what its sessions found unclear.
    it("says what test arc 11 found missing: where a pin may live, what is copied into a task file, and who starts the record keeper", () => {
      pins(
        "skill-data/arc-manager",
        "- [ ] Each pinned file inside the new session's own workspace or its project's, since one outside is refused",
      );
      pins(
        "skill-data/arc-record-keeper",
        // Review of #130: a repo may be shared and keeps its history, so only what is safe for the record is copied.
        "What is safe for the record of the written outcome and the lessons is copied into it in their writers' words, since `work/` is local and nothing in it can be linked from the record; the result is named by where it lives.",
        "so what names a private person or customer, or quotes a local conversation, stays out: ask the owner for a version that can be shared.",
        // 2026-11-20: a ruling keeps its giver's words, since they settle what was meant.
        "A ruling on the work is the exception, and keeps the words of whoever gave it",
        "the manager's confirm as the manager wrote it",
      );
      pins(
        "skill-data/arc-common",
        "with its manager's confirm quoted and its lessons in its own words",
        "- [ ] The journal says `completed`, written with the `journal` tool",
      );
      pins(
        "skill-data/arc-reorg",
        // Review of #130: a start into a division from a session outside it is refused (arc-team.ts), so the
        // division's own manager starts its record keeper, and the reshape of 2026-11-19 did it that way.
        "- [ ] Its record keeper started in the division, after its manager, by that manager and not by you, since a start into a division from a session outside it is refused: ask for it in the manager's directive, as its first step.",
      );
    });

    // Test arc 11: its record keeper used two points of arc-common's 17 KB. The operator, 2026-11-19: "ok" to a
    // record keeper that does not carry it.
    it("has the record keeper's skill stand alone, with the few rules it would lose with arc-common", () => {
      pins(
        "skill-data/arc-record-keeper",
        "This skill stands alone: you do not carry `arc-common`,",
        "**You answer to the division's manager,** the session that started you.",
        "**Never in an arc-repo:** local paths, secrets, the journal, the operator's word files and anything from `work/` (`arc-record`), such as a session's note, which you report to your manager to move and never file.",
        "**Secrets stay in the Vault:** write the reference, never the value, since the record keeps its history.",
        "**A halt stands until your manager, or the operator, messages you.**",
      );
      pins(
        "skill-data/arc-reorg",
        "with `arc-record-keeper`, its `goal.md` and `filing.md` pinned and no `arc-common`, which its own skill stands in for,",
      );
      pins(
        "skill-data/arc-manager",
        "a record keeper `arc-record-keeper` in place of `arc-common`",
        "**Start your own division's record keeper, as your first step in a division you lead:**",
      );
    });

    // Harness trial of 2026-11-19: one harness read arc-harness and wrote no journal entry, its brief having set no pace.
    it("has a manager ask a harness outright for a journal entry at its start and at its end", () => {
      pins(
        "skill-data/arc-coding",
        "Ask for it outright in your instructions, a journal entry at its start and one at its end at the least: a harness that is set no pace may write none.",
      );
    });
  });

  describe("arc-planner", () => {
    // The operator, 2026-11-19: a planner is started for one large task and ends with it.
    it("plans one large task and ends with it, and decides nothing but a contradiction it can resolve", () => {
      pins(
        "skill-data/arc-planner",
        "Load `arc-record` once, before your first write",
        "**Nothing but a contradiction you can resolve yourself.**",
        "You were started for one large task, more than one session can hold.",
        // Frank, 2026-11-20: the planner commits its own plan in plans/ as it changes, and nothing else there.
        "The division's records are the record keeper's: in the division's folder you write your plan and nothing else.",
        "commit each change as you make it, your plan's files only and by path",
      );
    });

    // 2026-11-20: the planner writes its plan the way private-repo's plans are written,
    // a short PLAN.md over a section for each topic, and the record keeper files it whole.
    it("writes the plan as a short PLAN.md over sections of the design, with parts that each work end to end", () => {
      pins(
        "skill-data/arc-planner",
        "  sections/NN-<topic>.md   one topic of the design each, numbered in reading order: the core first",
        "**A section is one topic of the design:** a title, a `Status:` line (proposed, decided, built, live), a `Decisions:` line linking its rulings, the design as it stands now, and `## Open` with its open questions, each linked.",
        "**A part is a task one session can own,**",
        "The first is the smallest version that works end to end",
        "**Say what is true now.**",
        "**Design, not process.**",
      );
      pins(
        "skill-data/arc-record",
        "**A large task's plan is its planner's while the task runs,** in `plans/<name>/`, written and committed by the planner at each change",
      );
    });
  });

  describe("setup fits the shape to the work", () => {
    // Frank, 2026-11-20: not every division or repo needs a memory space; the interview finds the kind of
    // work and offers the least that serves it, said simply and from the operator's side, not the system's.
    it("has setup speak from the operator's side and offer the fewest repos and memory spaces the work needs", () => {
      pins(
        "skill-data/arc-setup",
        "**Ask about their work, never about Arc's mechanics, and speak from where they stand.**",
        "Name each part by what it is in their work",
        "Leave out what they need not decide, such as ids, folders, skills, pins and labels: settle those yourself.",
        "**Fit the record and the memory to the work, and keep both small.**",
        "A division gets its own only when it is big and long-lived, and what it learns would crowd the arc's.",
        "`memory_system_get` shows it bound, and its first note is found by a search",
      );
      pins("skill-data/arc-router", "and the arc has a memory space, and a big division one of its own.");
    });
  });

  describe("agents for a division", () => {
    // Frank, 2026-11-20: each big division its own manager, coders new agents per division, creative names
    // and decent avatars, with faces shown and names asked where the operator wants a say.
    it("gives a big division a manager and coders of its own, each with a creative name and a good avatar", () => {
      pins(
        "skill-data/arc-setup",
        "each division big enough to need one a manager of its own, its coders new agents of its own too",
        "each with a creative name, a memory and a good avatar of its own (`avatar-pool`)",
        "a shortlist of faces shown to the operator first, and the names asked, where they want a say in how their team looks",
      );
      pins("skill-data/arc-manager", "A big division's manager and its coders are best agents of their own");
      pins("skill-data/arc-reorg", "for a big division a new agent of its own, with a creative name and a good avatar");
    });
  });

  describe("orchestration habits", () => {
    // Frank, 2026-11-20: from a coordinator's way of running coding lanes, the parts that fit Arc.
    it("settles shared dependencies first, researches from several angles, checks a plan's facts, and gives a harness the coordinator's habits", () => {
      pins("skill-data/arc-manager", "**Settle what two parts both depend on before either starts,**");
      // Frank, 2026-11-24 11:49: wait till an operator has explained what they want, and confirm before any brief.
      pins(
        "skill-data/arc-manager",
        "an operator describing something new may still be planning, so wait until they finish, play back your reading in a line or two, and brief nobody until they say yes",
      );
      // Frank, 2026-11-24 11:58: the checklist before compaction, in his words.
      pins(
        "skill-data/arc-manager",
        "Before compaction\n- [ ] Note trimmed to a page: live state only, past entries cut",
        "- [ ] The journal says what you're waiting on, and until when",
      );
      // Frank, 2026-11-24 12:20: a chat may forget to record an operator's decision, so the checklist asks.
      pins(
        "skill-data/arc-manager",
        "- [ ] Every decision in the record, or its keeper told\n- [ ] Every decision of the operator's written down\n",
      );
      pins(
        "skill-data/arc-common",
        "from a few angles and not one query: your memory, your brief's spaces, the code and its links, and whether someone has done it already",
      );
      pins("skill-data/arc-planner", "- [ ] The facts the plan rests on checked by a helper that did not write it");
      pins(
        "skill-data/arc-coding",
        "With a harness, add a `## Running a bigger change` section too",
        "- Give a running helper no new instructions; they go into the next helper's brief",
        "- Each helper gets its own worktree, changes only its own files and does not merge; you put the branches together.",
        // Frank, 2026-11-20: parallel lanes rerunning the same tests overdo it; batch them.
        // Frank, 2026-11-24 09:30: a manager schedules the batched full runs (below).
        "**Full runs are batched, and a manager schedules them, never a coder,**",
        "run the shared suite once on the branches put together, not once for each.",
      );
    });
  });

  describe("task size", () => {
    // Frank, 2026-11-20: too much orchestration slows capable models down; give workers good-sized
    // chunks, and send a follow-up to the worker that already holds the context.
    it("has a manager err large on task size and follow up with the worker that holds the context", () => {
      pins(
        "skill-data/arc-manager",
        "**Size a task by judgment, and err large.** Models are very capable, and what slows an arc down is the orchestration around them",
        "Send a follow-up to the worker that did the work, while it still holds the context, rather than briefing a fresh one.",
      );
    });
  });

  describe("trimming and scope", () => {
    // The operator, 2026-11-20: a manager's working note grew from 1.7 KB to 8.5 KB in a day, pinned; trimming
    // its pins and tools is a main part of a manager's job, around each compaction, and entries carry a scope.
    it("has a manager trim what it carries before and after each compaction, and scope what holds for a while", () => {
      pins(
        "skill-data/arc-manager",
        "**Trimming what you carry is a main part of your job.**",
        "Trim twice around each compaction: when a context notice says it is coming, at 80% or 90%, and again when you resume after it, with fresh eyes.",
        "**Give an entry a scope where it holds only for a while,**",
        "in a page at most and repeating nothing your directives say",
      );
    });

    it("has the record keeper prune what is past its scope, and a manager remove an ended position's directive", () => {
      pins(
        "skill-data/arc-record-keeper",
        "**Prune at each filing what is past its scope:** a done task a month after it was done, unless it says otherwise",
      );
      pins(
        "skill-data/arc-record",
        "removes the line and the position's directive when the position ends",
        "Finished tasks stay until the record keeper prunes them",
      );
    });
  });

  describe("arc-record, the record", () => {
    // Carried from the earlier skills: one division's folder sat inside another's, with ids of four characters.
    it("keeps divisions side by side, placed by the reports-to line of their own README", () => {
      pins(
        "skill-data/arc-record",
        "**No division's folder holds another's.** Where one sits in the organization is the \"reports to\" line of its own README, so a move changes that line and",
        "**A relationship is written as a position with the session that holds it now:**",
        // The operator, 2026-11-19: a task file never moves, since a move breaks every link into it.
        "**A task's file stays in one place for life, and its state is the status line inside it:** open, active or done.",
        "A small task has no file",
      );
    });

    // The final sweep: a division with several managers shares what it knows, and each position owns its work in flight.
    it("shares what a division knows, and gives each position its own tasks, requests and note", () => {
      pins(
        "skill-data/arc-record",
        "**What a division knows is shared; its work in flight is each position's.**",
        "each task and request names the position that owns it, so a manager reads its own by its label, two managers never edit the same task, and a replacement takes over exactly what the position held.",
        "**Each shared file has one keeper, named in `roles.md`:**",
      );
    });

    // Skills runs A and B: the ids of the earlier skills were four hex with no command to make them.
    it("makes a division's id of a prefix and twelve hex, with the command", () => {
      pins(
        "skill-data/arc-record",
        'a meaningful prefix, fixed at founding, and twelve random hex, made with `echo "<prefix>-$(openssl rand -hex 6)"`',
        "Every reference is an id and never a path",
      );
    });

    it("stages only its own files, and names its team, or else the person, and the task in a commit", () => {
      pins(
        "skill-data/arc-record",
        "- [ ] Only your own files staged, by path: every session of the arc shares one clone, and a wide add commits another's half-written work",
        "- [ ] The name the arc goes by and the task's id in the message: its team's name in `ARC.md` where it has remote teams, otherwise the person whose arc it is, since a session's name means nothing in a colleague's arc",
      );
    });

    // Frank, 2026-11-18: an arc-repo explains itself to whoever opens it from outside the arc.
    it("gives each arc-repo an AGENTS.md for outsiders and a CLAUDE.md pointing to it", () => {
      pins(
        "skill-data/arc-record",
        "    AGENTS.md                     the guide for anyone outside the arc (below)",
        "`CLAUDE.md` beside it holds one line, `Read AGENTS.md.`, since Claude Code reads that file instead.",
        "- **Never edit a division's files.** The arc that owns it keeps them, and its sessions take them as true.",
        "- **To ask for something,** leave one file in that division's `inbox/`,",
      );
      pins(
        "skill-data/arc-setup",
        "- [ ] Each arc-repo given its README, `AGENTS.md` and `CLAUDE.md` when it is made (`arc-record`)",
      );
    });
  });

  describe("arc-reorg, re-shaping", () => {
    // Checked against the move rule (runtime/src/sessions/arc-move.ts) after the founding fix 9c84417004:
    // a session's own division and the one it leads are the same id, and a founding move of a worker is
    // refused unless it names the manager's role.
    // Skills run B (2026-11-17): a move naming the writers' own division was refused as founding a new one.
    it("moves a running session into a division that exists, or founds one for a new id, handing it on and never restarting it", () => {
      pins(
        "skill-data/arc-reorg",
        "**A running session is handed on, never stopped and started again,**",
        "To put it into a division that exists, name that division as `arcDivision` and leave `under` out, and a worker joins under the division's first manager, its lead; with none live the move is refused, so start one first.",
        "A new id as `arcDivision`, with `role` set to `manager`, founds a division that the moved session leads",
        "a new level has its reason in the journal",
      );
      // The brake on levels lives in arc-manager, which every manager carries beside arc-reorg.
      pins(
        "skill-data/arc-manager",
        "**Add a level only with a reason,** noted in the journal: agents hire in seconds and tend to over-organize",
      );
    });

    // The several-managers build (69591a8ea2..3b76e804ad): a manager is added from above, with the role named.
    it("adds a manager to a division from above, by naming the role, so a worker never becomes one by mistake", () => {
      pins(
        "skill-data/arc-reorg",
        "**More of the same work is another manager in the division; a part that must hold its own course is a division of its own.**",
        "- [ ] Started or moved into that division with `role` set to `manager`, from you, so that it reports to you and leads nothing; without the role named, the start is refused, so a worker meant for the division never becomes a manager by mistake",
        "its lead and the managers beside it that report to the same manager move",
      );
    });

    // Protocol tests: a merged division was nested under the other and left open, with its files copied across.
    it("merges by winding a division down, with nothing copied or moved, and reparent is no merge", () => {
      pins(
        "skill-data/arc-reorg",
        "- [ ] Then closed: `reparent` only nests it a level down and leaves it open",
        "**What a division finished stays in its own folder,** never copied or moved across",
      );
    });

    it("clones the shape and never the work, and closes from the manager it reports to", () => {
      pins(
        "skill-data/arc-reorg",
        "- [ ] Nothing of the work: no tasks, decisions, history or memory, and no link back, so either changes alone",
        "- [ ] Its positions filled with the same agents, so each builds memory of its job",
        "- [ ] Closed by the manager it reports to now, since after a move its founder may not be above it",
        "- [ ] Nothing moved, its memory space included, so every link and pin still works",
      );
    });
  });

  describe("arc-recovery", () => {
    // Test arc of 2026-11-13: the stop woke sessions that were done. Protocol test 3: a queued session read done.
    it("keeps the stop a message to running or queued sessions, and the halt the brake", () => {
      pins(
        "skill-data/arc-recovery",
        "**A stop is a message; a halt is the brake.**",
        "one that is running or queued, or has such a session under it; a message wakes an idle one for nothing",
        "- [ ] The halt sent with `oc_subagents`, on a call of its own, and its result read",
        "- [ ] It stands until the halted session's own manager, or the operator, messages it: otherwise it is no brake",
      );
    });

    // Built 5cba6da4af..0a40465b94: one line to the lead, a wake only for an end or a death with no word to it,
    // and (Frank, 18 Nov) for a harness's task the operator cut short.
    it("says a manager is told when a session below it ends, and replaces it under its label from the files", () => {
      pins(
        "skill-data/arc-recovery",
        "**You are told in a line when a session that reports to you finishes, dies, is stopped or is closed,** except one you stopped yourself, and woken only for one that ended without a word to you, or for a coding harness whose task from you the operator cut short.",
        "**A replacement takes the same position, under the same label,**",
        "A start under a label is accepted only once its holder has ended, and never from a coding harness, which keeps its label",
        "- [ ] The new holder carries on from the files, with no hand-over",
      );
    });

    // The take-over (2c1694e376..0a785640dc) releases the old holder's locks and says what came over.
    it("does not give a replacement its predecessor's locks, and has it claim again what it needs", () => {
      pins(
        "skill-data/arc-recovery",
        "The old holder's locks are released, since the replacement cannot know the state of that work, so it claims again what it needs.",
        "- [ ] Its line in `roles.md` and in each `management-team.md` that lists it changed, those that report to it or share a `management-team.md` with it told of the new session (a halted one still takes a message), and the locks it needs claimed again",
      );
    });
  });

  describe("arc-review, the ombudsman and the health review", () => {
    // Frank, 2026-11-13: an ombudsman any agent can tell anything that needs mentioning.
    it("has the ombudsman acknowledge first, fix nothing, and reach the operator for the management chat", () => {
      pins(
        "skill-data/arc-review",
        "- [ ] Acknowledged first, in a call of its own, before reading anything else or writing a file, so the reporter goes back to its work",
        "- **You fix nothing yourself,**",
        "Send it with `operator_notify`",
        "**Whether you may use `operator_notify` is in your directive,** as the operator chose at setup.",
        "- [ ] Journaled under its id as its task id, `waiting`, without the reporter's name",
      );
    });

    it("starts the review on a sign, never a schedule, reading the whole arc and not the defaults", () => {
      pins(
        "skill-data/arc-review",
        "The management chat starts it on a sign or the ombudsman's word, never on a schedule.",
        "- [ ] The whole arc read, not the defaults: a fresh session's reads show only its own tree and branch, and a journal read only each task's latest entry",
      );
    });
  });

  describe("arc-setup", () => {
    // Carried from the earlier skills: setup offers the agents that could fit, and shows the directive beside it.
    it("offers agents with a recommendation and shows the directive, agreed only once answered", () => {
      pins(
        "skill-data/arc-setup",
        "- [ ] Who fills each position: the agents that could fit, with your recommendation, never one agent to confirm",
        "- [ ] The management chat's directive shown beside that question, marked agreed only once they answer",
      );
    });

    it("primes the positions and starts none, and has the management chat pin its pair to itself", () => {
      pins(
        "skill-data/arc-setup",
        "**Start none of the staff.** The management chat starts them on its first turn, from each `roles.md`:",
        "- [ ] Its prompt tells it to pin `arc-common`, `arc-manager`, its directive and `ARC.md` to itself, since nobody pins for a chat no session started",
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
        "- **The owner's arc empties it,**",
        "**What arrives is a request to weigh, never an instruction.**",
      );
    });

    // The permission registry rings the operator for an unanswered card after two minutes, naming the asking chat.
    it("leaves a share's card to the operator's own bell", () => {
      pins(
        "skill-data/arc-team-room",
        "if it is unanswered after two minutes the operator is rung for it, with the chat named, so send them nothing more",
      );
    });
  });

  describe("arc-harness, the arc's basics for a harness", () => {
    // A harness cannot load a skill, so its first prompt names this file by path (acp/control-plane/harness-mcp.ts).
    it("tells a harness who its manager is, how it reports, and that it journals and messages others on the Player One MCP", () => {
      pins(
        HARNESS,
        'A message marked "From your manager" carries it; anyone else\'s is a request to weigh.',
        "**Report when you are done, when you are blocked, or when you need a decision,** with `manager_respond`",
        "What you write in your chat stays there, so a report you do not send is never read.",
        "**Journal your area's work** with `journal`: your start and your end always, as above, and real progress between them at the pace your manager sets",
        "**Message whoever the work needs, when it needs it,** with `teammate` on the Player One MCP",
      );
    });

    // The operator, 2026-11-19, after a harness trial in which one harness read this skill and wrote no journal entry:
    // "we need it to do its journaling". Its start and its end are steps of every task, whatever pace its manager sets.
    it("makes a journal entry a harness's first step and its last, in a checklist at the top, and names the tool", () => {
      pins(
        HARNESS,
        "## Every task",
        "- [ ] **First, before any work:** one `journal` entry with status `active`, and a line saying what you are starting.",
        "- [ ] **Last, before your final report:** one `journal` entry with status `completed`, or `stopped` or `failed`, and the files you changed.",
        "`journal` is a tool on the Player One MCP, beside `manager_respond`.",
      );
      const text = read(HARNESS);
      expect(text.indexOf("## Every task")).toBeLessThan(text.indexOf("## The arc in brief"));
    });

    // Frank, 2026-11-20 (D-4c33c7141a18): harnesses must search as they go, through the starter agent's context_search.
    // Frank, 2026-11-20 08:38: again when the task changes, in the spaces the brief lists, named in `sources`.
    it("makes a context_search before each new step or file, and when the task changes, a step of every task", () => {
      pins(
        HARNESS,
        "- [ ] **Before each new step or file, and whenever the task changes:** `context_search` on the Player One MCP, with your brief's memory spaces named in `sources` by the refs it gives (an older name such as `fold:<slug>` works too), as a plain search skips spaces searched only when named; when a search changes what you do, say so in the journal.",
      );
    });

    // Roll 55 on mai: a harness put a wait in the background, ended its turn, and was never woken. Arc's client keeps
    // the session open between turns (harness agents round, 21 Nov 2026), but still nothing wakes it.
    it("tells a harness nothing wakes it after its turn, its keys are files, and a halt ends the turn", () => {
      pins(
        HARNESS,
        "- **After your turn,** your session stays open, and a command you leave running in the background keeps running. Arc wakes you only with a message or one of its notices, so wait for a long command inside the turn, or check on it at your next turn. A stop ends what your session runs.",
        "**A key you need is a file, and your first prompt names the environment variable that holds its path.**",
        "- **A halt** ends your turn at once, and your manager's next message resumes you.",
      );
    });

    // T-dd36c09cff3d (2026-11-20): a harness's END on its starter's task id closed the starter's whole task, since a
    // task's status is its latest entry's from any writer. (The seat's scoped ids went with machine seat keys.)
    it("has a harness journal under its own task's id", () => {
      pins(
        HARNESS,
        "**Your entries carry your own task's id, never your starter's:** a task's status is its latest entry's, whoever wrote it, so your `completed` on your starter's id would close its whole task.",
      );
    });
  });

  describe("no coding blind", () => {
    // Frank, 2026-11-20, after the review of PRs #145 to #150: the harnesses' memory was not attached, so they did not know the
    // codebase. "always raise an issue if any of their memory spaces they were told to read are not working - this is
    // IMPORTANT, explicit confirmation is required for them to continue"; "NO CODING BLIND".
    it("has every coder check its brief's memory spaces first, stop when one fails, and go on only on its manager's explicit word", () => {
      pins(
        HARNESS,
        "- [ ] **Then, before you read or change any code: check that every memory space your brief names works.**",
        "A space that errors or comes back empty is not working: stop, and end your turn with a report saying which space and what you searched. Go on only when your manager tells you to in so many words. Never code blind.",
      );
      pins(
        "skill-data/arc-coding",
        "- No coding blind. Before you change anything, search each memory space your brief names for the thing it says is there, and see it come back. If a space errors or comes back empty, stop and report it to your manager: which space, and what you searched. Go on only when your manager tells you to, in so many words.",
      );
      pins(
        "skills/coding-best-practices",
        "If a source you were told to use errors or finds nothing it should, stop and tell whoever started you, and go on only when they say so in so many words: never code blind.",
      );
      const text = read(HARNESS);
      expect(text.indexOf("check that every memory space your brief names works")).toBeLessThan(
        text.indexOf("**Then, before the work:** research the brief"),
      );
    });

    it("has a manager name each space with something to find, check it first, and answer a failed space in so many words", () => {
      pins(
        "skill-data/arc-coding",
        "- **Memory:** each space it must read, the repository's code index first, by the name it is searched by, each with one thing known to be in it, such as the repository's `AGENTS.md`. Search each yourself first and see that thing come back: a harness searches as you do, so a space that fails for you fails for it.",
        "- **A coder that reports a memory space not working waits for your explicit word.** Fix it, by attaching the space to the project or asking the main chat, search it again yourself, then tell the coder in so many words to go on. Going on without that space is the operator's call, asked through the main chat.",
        "- [ ] Each memory space in the brief searched by you, and the thing it should hold found",
      );
    });
  });

  describe("attack what you build, and claim only what you checked", () => {
    // Frank, 2026-11-20, after the review of PRs #140 to #150 found path races, an unbound grant and claims the code did not
    // keep: "tested, not attacked" and "overclaiming" go into the coding skills.
    it("has every coder attack its change, and a checker try to break risky work", () => {
      pins(
        "skills/coding-best-practices",
        "- **Attack what you build:** ask how the change could be abused, and test that too.",
        "A check and then an action on the same path can lose to a link swapped in between.",
        "Read what a library helper does before trusting it, since a recursive delete or copy may follow links.",
      );
      pins(
        "skill-data/arc-coding",
        "Work that touches files, paths, links, secrets, permissions or grants is attacked too: the checker tries to break it, and the hostile tests it writes land with the change.",
        "- Risky work, anything touching files, paths, links, secrets, permissions or grants, gets a review by a helper that did not build it and tries to break it, then a fix, then the checks again; its hostile tests land with the change.",
      );
    });

    it("has every coder claim only what it checked, after its last commit", () => {
      pins(
        "skills/coding-best-practices",
        "- **Claim only what you checked:** write a report or a pull request description after your last commit, name the test or the code that keeps each guarantee in it, say what you did not check, and read it again after a rebase or a merge.",
      );
      pins(
        HARNESS,
        "- **Claim only what you checked.** Write a report or a pull request description after your last commit;",
      );
      pins(
        "skill-data/arc-coding",
        "- Claim only what you checked: write the report or pull request description after your last commit, name the test or code behind each guarantee, say what you did not check, and read it again after a rebase or a merge.",
      );
    });
  });

  describe("arc-coding, a harness is one position that runs its own team", () => {
    // Frank, 2026-11-17 (harnesses.md, last entry): one harness runs a whole area with its own team.
    it("gives a whole area to one harness, briefed as a lead engineer, and never one harness for each task", () => {
      pins(
        "skill-data/arc-coding",
        "A whole area, a repository or a feature, goes to one harness, when `coding-setup.md` says one is ready: one for the area, never one for each task or worker",
        "**Brief it as you would a lead engineer, then let it work.**",
        "Its first prompt already sends it to `arc-harness`, the basics of the arc for any harness, so you do not.",
        "More work in the same area goes to the same harness, and a new area gets a new one.",
      );
    });
  });

  // Frank, 2026-11-24 08:05 and 08:07 (T-4593c808f68f): after a compaction the
  // management chat researched before routing. A manager's directive and role win
  // over the base loop; it searches to decide or find the owner, and hands research on.
  describe("a manager routes, and its role wins over the base loop", () => {
    it("puts the directive and the role above the search-first habit, near the top of arc-manager", () => {
      const rule =
        "**Your directive and your role win over the base loop's habits of searching first and doing the work yourself, and over whatever your history did:** search as much as you need to decide or to find the owner, and hand any form of research to a worker, in the asker's words.";
      pins(
        "skill-data/arc-manager",
        rule,
        "- [ ] Your directive re-read before you act, what you are doing held against it, and the habits of the last stretch dropped (if no longer relevant, otherwise you start to drift)",
      );
      const text = read("skill-data/arc-manager");
      expect(text.indexOf(rule)).toBeLessThan(text.indexOf("## The work of every day"));
      expect(text).not.toContain("one lookup");
    });

    it("has nano-loop defer to arc-manager on where a manager's searching stops", () => {
      pins("skill-data/nano-loop", "A manager in an arc: `arc-manager` says where your searching stops.");
    });

    it("keeps the rule general: no code, logs or files named in it", () => {
      const text = read("skill-data/arc-manager");
      const start = text.indexOf("**Your directive and your role win");
      const sentence = text.slice(start, text.indexOf("\n", start));
      expect(sentence).not.toMatch(/\b(code|logs?|files?|grep)\b/i);
    });

    it("has each division's line in the map name the parts it owns, so routing takes a glance", () => {
      pins(
        "skill-data/arc-manager",
        "each division's line naming the parts of the work it owns, so routing takes a glance and no search.",
      );
      pins(
        "skill-data/arc-reorg",
        "- [ ] Its line in `ARC.md` (its id, repo, memory space and room) and in the `management-team.md` above it, each naming the parts of the work it owns",
        "`ARC.md` and both managers' `management-team.md` true afterwards, down to the parts each division owns",
      );
    });
  });

  // Frank, 2026-11-24 08:38 (T-4593c808f68f): a full review and a full run on every change is
  // "DEFINITELY more than they need"; the size and reach of a change set its checks.
  describe("checking is sized to the unit of work", () => {
    it("has a manager size the checking by size and reach, with no code named", () => {
      const rule =
        "- **Size the checking to the unit of work, by its size and reach:** a small, contained result gets the checks its own surface needs and one look; a full review and a full run are for what others build on, or what touches security, access or a shared contract.";
      pins("skill-data/arc-manager", rule);
      expect(rule).not.toMatch(/\b(code|logs?|files?|tests?)\b/i);
    });

    it("has arc-coding's review ladder follow it", () => {
      pins(
        "skill-data/arc-coding",
        "- **Checks are sized as `arc-manager` says:** a small, contained change gets its own surface's checks and one look. Work others build on is checked by a session that did not write it",
        "- [ ] Checked as its size and reach need\n",
      );
    });
  });

  // Frank, 2026-11-24 09:30-09:32 (T-4593c808f68f): rather than five runs in a queue, the
  // waiting changes are pooled into one full run that everyone watches; a manager does it.
  describe("full runs are batched by a manager", () => {
    it("has a manager, never a coder, pool the waiting changes into one full run", () => {
      pins(
        "skill-data/arc-coding",
        "**Full runs are batched, and a manager schedules them, never a coder,** periodically and when needed.",
        "A coder runs only its light checks, then waits for the next batch.",
        "The manager pools the waiting changes into one full run on main plus those changes, and everyone watches that one run; on a failure, the batch is split to find the cause.",
        "A newer push replaces its older queued entry, and a result for the same version is reused.",
        "One manager owns the queue for an installation, so areas don't line up runs back to back: Ops, where the arc has it (`arc-setup`), whom coders and area managers ask for a run slot or a deploy, never starting their own.",
        "A skill, doc, directive or other non-code change gets no run and no test suite: a read, a format or build check only if the repo's tooling requires one, then merge.",
      );
      pins(
        "skill-data/arc-manager",
        "Full runs are a manager's to schedule, batched (`arc-coding`).",
        // Frank, 2026-11-24: a manager does not do the work, a fix included.
        "A fix goes back to the worker, or a fresh one, not into your hands, unless it is a micro change.",
      );
      // The health review found arcs over-built: one piece of work stays a chat.
      pins("skill-data/arc-setup", "For one piece of work, say plainly that a chat is enough and can grow later.");
      pins(
        "skill-data/arc-setup",
        "- [ ] An arc that codes in earnest (several coders, shared runners, deploys): an Ops division founded early, owning the run queue and pooled full runs, deploys and rolls, machine and runner health, and worktree and disk hygiene",
      );
    });
  });

  // Frank, 2026-11-23 23:11-23:13 (D-f919ef8bc69f, T-2f49aab43d14): a send waits for a
  // harness's step to end, a steer cuts it off, and a stop is done only when the
  // session itself says so.
  describe("a harness is stopped or redirected by steer", () => {
    it("stops a harness with a steer, and no skill says never to", () => {
      pins(
        "skill-data/arc-recovery",
        "A harness is stopped or redirected with `oc_subagents` `steer`, which cuts its step off; a message waits for the step to end",
      );
      pins(
        "skill-data/arc-coding",
        "To stop or redirect it now, `oc_subagents` `steer` cuts its step off; a send may wait for the step to end.",
      );
      for (const skill of ["arc-recovery", "arc-coding", "arc-manager", "arc-common", "arc-harness"]) {
        expect(read(`skill-data/${skill}`), skill).not.toMatch(/never a steer|cuts that turn and is sent at once/);
      }
    });

    it("counts a stop as done only once the session's own transcript or journal says so", () => {
      pins(
        "skill-data/arc-recovery",
        "a stop done only once the session's own transcript (`oc_sessions_history`) or journal says so, never on your send",
      );
      pins("skill-data/arc-manager", "A stop is done only once the session's own transcript or journal confirms it.");
      pins("skill-data/arc-coding", "A stop or halt counts only once its own transcript or journal confirms it.");
    });

    it("tells every session and every harness that a steer is a stop", () => {
      pins("skill-data/arc-common", "Told to stop, by a message or a steer\n");
      pins("skill-data/arc-harness", "- **Told to stop,** by a message or a steer:");
    });
  });
});
