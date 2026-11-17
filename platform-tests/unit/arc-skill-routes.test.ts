import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const assets = path.resolve(import.meta.dirname, "../../runtime/assets");
const read = (rel: string) => readFileSync(path.join(assets, rel, "SKILL.md"), "utf8");

// What test arc 8 (2026-11-12) showed was missing from where each session
// reads it: main searched before loading arc-router, the manager started its
// workers without loading arc-new-team or arc-hand-down, wrote CONVENTIONS.md
// instead of space-<name>.md, and a worker listed every workspace.
describe("arc skill routes", () => {
  it("sends main straight to arc-router, with no search first", () => {
    const mainRouter = read("skills-agent/main/nano-main-router");
    expect(mainRouter).toContain("your first call is `skills_load` of `arc-router`, by name, with no `context_search` before it");
  });

  it("has a manager load arc-new-team and arc-hand-down before it starts anyone", () => {
    const manager = read("skill-data/arc-manager");
    const checklist = manager.slice(0, manager.indexOf("## What is different here"));
    expect(checklist).toContain("load `arc-new-team` first");
    expect(checklist).toContain("load `arc-hand-down` first");
  });

  it("names the space directive's file in the manager's checklist", () => {
    expect(read("skill-data/arc-manager")).toContain("5. Write the directive for your workers as `space-<name>.md` in your division's folder");
  });

  it("links a finished product by its path from ARC.md, never from the arc-repo", () => {
    const manager = read("skill-data/arc-manager");
    expect(manager).toContain("A finished product gets each file linked by its path from your division's line in `ARC.md`, taken from the task's report, and never from the arc-repo");
    expect(manager).not.toContain("README.md` too");
  });

  // Frank, 2026-11-12: every finished product, code or not, lives outside the
  // arc-repo, which holds only planning and orchestration.
  it("keeps every finished product out of the arc-repo, stated once where the layout is taught", () => {
    const repository = read("skill-data/arc-repository");
    expect(repository).toContain("An arc-repo holds only planning and orchestration: goal, plan, decisions, tasks, research and the like. Output, code or not, goes anywhere outside it");
    expect(repository).toContain("never in the arc-repo");
    expect(repository).not.toContain("a folder named for what it is");
    expect(repository).not.toContain("no other home");
    expect(read("skill-data/arc-hand-down")).toContain("outside any arc-repo");
  });

  it("has a session look around one folder at a time, never with workspace_list", () => {
    const common = read("skill-data/arc-common");
    expect(common).toContain("list one folder at a time with `workspace_list_files({ path })`");
    expect(common).toContain("`workspace_list` takes no filter");
  });

  // Test arc 9 (2026-11-12): setup sent a real Telegram test before asking;
  // main, manager and worker each read all six files of a space; main did the
  // manager's work; and nobody linked the finished files from ARC.md.
  it("offers the channel test and sends it only on a yes", () => {
    expect(read("skill-data/arc-setup")).toContain("offer to send one test through the channel they rely on; send it (`action: \"test\"`, `channel`) only if they say yes");
  });

  it("says how many files a manager may inspect itself", () => {
    expect(read("skill-data/arc-manager")).toContain("look yourself only if it is no more than a few files, since a manager does not do the work (\"a few\" means about five or fewer)");
  });

  it("has sessions work from the space directive rather than re-reading the sources", () => {
    expect(read("skill-data/arc-common")).toContain("Once a space has its `space-<name>.md` directive, work from it rather than re-reading the space's sources");
  });

  it("leaves a division's own work to its manager, not the main chat", () => {
    expect(read("skill-data/arc-setup")).toContain("The main chat sets the arc up and hands down; a division's own work, reading its sources and writing its decisions included, is its manager's.");
  });

  it("has whoever writes ARC.md link the finished files", () => {
    expect(read("skill-data/arc-manager")).toContain("Whoever writes `ARC.md` links it there");
    expect(read("skill-data/arc-repository")).toContain("a division's line as well when that manager's directive keeps it out of `ARC.md`");
  });

  // Test arc 10 (2026-11-12, coding): main told its manager a seven-file
  // repository had six files and the manager read all seven itself; the
  // arc-repo's commits carried the host's address; a finished team was written
  // "done"; main loaded three agent-create skills for one call; and deadlines
  // were 45, 20 and 15 minutes for jobs of 3 minutes, 30 s and 25 s.
  it("has a manager count a space's files first, and load arc-coding before reading a repository", () => {
    const manager = read("skill-data/arc-manager");
    expect(manager).toContain("List the space and count its files before you open any: more than about five goes to one agent (step 2), and in a repository you load `arc-coding` first");
    expect(manager).toContain("5. Write the directive for your workers as `space-<name>.md`");
  });

  it("keeps main from counting or describing a space's files for its manager", () => {
    expect(read("skill-data/arc-setup")).toContain("a directive to a manager does not count or describe a space's files: that is the manager's inspection");
  });

  it("gives an arc-repo a commit identity naming the arc, never the host's", () => {
    expect(read("skill-data/arc-repository")).toContain("`git config user.name` and `git config user.email`, local to that repo, naming the arc");
    expect(read("skill-data/arc-repository")).toContain("never the machine's default or a person's address");
  });

  it("states a division's status words once: a finished division stays active until it is closed", () => {
    const repository = read("skill-data/arc-repository");
    expect(repository).toContain("`planning`, `active` or `closed`. A division whose work is finished stays `active` until it is closed (`arc-close-team`); `done` is not a status.");
    expect(repository.match(/`planning`, `active` or `closed`/g)).toHaveLength(1);
  });

  it("needs no other skill to create or start the coding agent", () => {
    expect(read("skill-data/arc-setup")).toContain("no other skill is needed to create or start it");
  });

  it("sizes a deadline to the usual time for the work", () => {
    const handDown = read("skill-data/arc-hand-down");
    expect(handDown).toContain("**Size the deadline to the work.** A deadline is the usual time for that kind of work and a little over, in agent time");
    expect(handDown).toContain("A deadline timer is set, in agent time and sized to the usual time for that work");
  });

  // 2026-11-12, the operator: research is done a lot, so the arc keeps one
  // catalogue every team reads before researching and files into afterwards.
  it("keeps one research catalogue for the whole arc: read first, file after, add only", () => {
    const common = read("skill-data/arc-common");
    expect(common).toContain("Before research that takes more than a quick look, read the index");
    expect(common).toContain("use it and say so in your report rather than redoing it");
    expect(common).toContain("After research that took real effort or that another division could use, whoever did it files it");
    expect(common).toContain("`workspace_edit_file` (exact-text replacement, under a lock), never by rewriting the index");
    expect(common).toContain("If the arc has no index yet, a manager makes it with the header in `arc-repository`");
    expect(common).toContain("Never rewrite another session's file: file a newer one and mark the old line \"(superseded by <file>)\"");
    expect(common).toContain("go in `private/`, not here");
    const repository = read("skill-data/arc-repository");
    expect(repository).toContain("the arc's catalogue of research, for every division");
    expect(repository).toContain("One line a piece, newest first, added directly under the `---` below");
    expect(repository).toContain("is copied into that arc-repo's own `research/`");
    expect(read("skill-data/arc-setup")).toContain("Make `research/INDEX.md` in the arc's folder now");
    expect(read("skill-data/arc-hand-down")).toContain("name the arc's `research/INDEX.md` in the brief, by its path");
    expect(read("skill-data/arc-worker")).toContain("research that took real effort filed in the arc's `research/`");
  });

  // Frank, 2026-11-13: every arc has an ombudsman under the main chat that any
  // agent can tell anything that needs mentioning, up to whistleblowing.
  it("tells every session the ombudsman is there, how to reach it, and that work questions stay with its manager", () => {
    const common = read("skill-data/arc-common");
    expect(common).toContain("**The arc has an ombudsman, always there, for anything you think needs mentioning:**");
    // A report written as a file in the reporter's own space is one its manager can read.
    expect(common).toContain("Write it in the message itself, a few lines with no file in your space");
    expect(common).toContain("the label made of your arc's name and `-ombudsman`, such as `arc1-ombudsman`, which `ARC.md` also names");
    expect(common).toContain("You need no one's permission and it does not pass through your manager");
    expect(common).toContain("Work questions still go to your own manager.");
  });

  it("has the main chat start the ombudsman at setup beside the planner, holding operator_notify, with the operator's word on using it in its directive", () => {
    const setup = read("skill-data/arc-setup");
    // The label setup gives it is the one arc-common tells every session to send to.
    expect(setup).toContain("with the label `<arc name>-ombudsman`");
    expect(setup).toContain("a specialist in the top division beside the planner");
    expect(setup).toContain("Start it before the first manager");
    expect(setup).toContain("`arc-ombudsman` beside `arc-worker` and `arc-common` in its skills, and `operator_notify` beside the usual tools");
    // A report about the main chat cannot go through the main chat, so the ombudsman's notify is its own question.
    // Every ordinary agent keeps operator_notify on its floor (tools/policy/visibility.ts), so the answer goes in the directive.
    expect(setup).toContain("Ask separately whether the ombudsman may use `operator_notify`, even when nothing else may go outside, since a report about this chat cannot go through it");
    expect(setup).toContain("anything the operator has said they want to hear from it, and whether it may use `operator_notify`");
    expect(setup).toContain("- [ ] The ombudsman added beside it, with `operator_notify` among its tools, its directive saying whether it may use it, and its label in `ARC.md`");
  });

  it("has a manager answer what the ombudsman sends and never ask who reported", () => {
    const manager = read("skill-data/arc-manager");
    expect(manager).toContain("**The ombudsman may send you a matter to act on**");
    expect(manager).toContain("never ask who reported it");
    expect(manager).toContain("never stands between the ombudsman and the operator");
  });

  it("gives the ombudsman its register, the three outcomes, independence and the operator route", () => {
    const ombudsman = read("skill-data/arc-ombudsman");
    expect(ombudsman).toContain("parent: arc-worker");
    expect(ombudsman).toContain("You never fix anything yourself, not even one line, and you never punish");
    expect(ombudsman).toContain("**Merge repeats.**");
    expect(ombudsman).toContain("**Decide, one of three.** Close it with a note back to the reporter");
    expect(ombudsman).toContain("**A report about a manager goes past that manager,**");
    expect(ombudsman).toContain("**Follow up on what you route.**");
    expect(ombudsman).toContain("**The reporter's name goes no further than acting on it needs.**");
    expect(ombudsman).toContain("**Go straight to the operator** when the main chat is the subject, or when the matter is serious");
    expect(ombudsman).toContain("`operator_notify({ message, urgency })`");
    expect(ombudsman).toContain("`ombudsman/register.md` in the top division's arc-repo");
    expect(ombudsman).toContain("| Id | Date | From | Summary | Status | Outcome |");
    expect(ombudsman).toContain("`From` is the reporter's position in words, such as \"a worker on billing\", never a label");
    expect(read("skill-data/arc-repository")).toContain("ombudsman/register.md");
    expect(read("skill-data/arc-repository")).toContain("the ombudsman keeps its register (`arc-ombudsman`)");
  });

  it("routes a concern or a complaint about the process to the ombudsman from arc-router", () => {
    const router = read("skills/arc-router");
    expect(router).toContain("arc-ombudsman for the ombudsman, which any session tells a concern, a risk or a complaint about the process");
    expect(router).toContain("any session can tell the arc's ombudsman a concern, past its own manager (`arc-ombudsman`)");
  });

  // Frank, 2026-11-13: setup interviews the operator before it builds, says when
  // a chat or a job would do, and builds only the layout the operator confirms.
  it("runs the interview before anything is built, offers a chat or a job for one piece of work, and builds only a confirmed layout", () => {
    const setup = read("skill-data/arc-setup");
    const interview = setup.indexOf("## The interview, before anything is built");
    expect(interview).toBeGreaterThan(-1);
    expect(interview).toBeLessThan(setup.indexOf("## Building it"));
    expect(setup).toContain("what they are starting and what finished looks like");
    expect(setup).toContain("how many parts, sites or events run side by side, and for how long");
    expect(setup).toContain("which agents exist and which must be designed first, with their profiles, skills, access and keys");
    expect(setup).toContain("where finished work goes, with any limits on budget, deadlines or approvals");
    expect(setup).toContain("Then judge, from the answers and not from a count: an arc has no size threshold.");
    expect(setup).toContain("say plainly that Arc is for heavy planning across several divisions, and offer a regular chat, a helper (`delegate`) or a job (`work-router`) instead, naming all three");
    expect(read("skill-data/arc-overview")).toContain("one piece of work, however large, is a chat, a helper (`delegate`) or a job (`work-router`)");
    expect(setup).toContain("Change it as they ask, and build only once they confirm it.");
    expect(setup).toContain("last of all, after the planner and the ombudsman");
  });

  // Frank, 2026-11-13: setup suggests a project of its own when the arc's domain
  // needs one, or at least says how projects work, from the projects skill.
  it("asks which project the arc belongs in, points to projects, and pins again after moving the chat", () => {
    expect(read("skill-data/arc-setup")).toContain("what finished looks like; whether it needs a Player One project of its own;");
    const overview = read("skill-data/arc-overview");
    expect(overview).toContain("**Is it an area of their life or work of its own, or part of one they already keep here?**");
    expect(overview).toContain("suggest a project of its own, with a sentence on what projects are for; `projects` has the tools to check, make and switch");
    // A project switch drops the chat's loaded skills and skill pins (session-skill-state.ts), and setup
    // pinned two before the interview; a pin reaches the prompt only on the next run.
    expect(overview).toContain("pin `arc-manager` and `arc-common` again, load `arc-setup` again, and build nothing in that run");
    expect(read("skills/projects")).toContain("## When a project is worth making");
  });

  // Frank, 2026-11-13: an arc's parts are divisions, which hold divisions, teams
  // or both; a team's lead is its division's manager until it outgrows a shared one.
  // The runtime's names followed after the 4.0.25 tag, still reading the old ones.
  it("defines divisions and teams once, and names a division's id, option and folder with the old names once", () => {
    const common = read("skill-data/arc-common");
    expect(common).toContain("**A division** is one part of an arc's work, a site or an event, with a manager of its own");
    expect(common).toContain("holds divisions, teams or both, as its manager decides");
    expect(common).toContain("**A team** is a group of workers in a division under one lead, by default the division's manager, who may lead several");
    const arcSkills = [
      "skills/arc-router",
      ...readdirSync(path.join(assets, "skill-data"))
        .filter((name) => name.startsWith("arc-"))
        .map((name) => `skill-data/${name}`),
    ];
    const saying = arcSkills.filter((skill) => /runtime('s names)? (still )?calls? a division a team|runtime's name for/.test(read(skill)));
    expect(saying).toEqual([]);
    expect(common).toContain(
      "A division's id is `div-` and four random hex characters such as `div-a1b2`, kept for its life: `arcDivision` on a start, `division` in the journal and the tree, and its folder is `divisions/<id>-<name>/`.",
    );
    const oldNames = arcSkills.filter((skill) => read(skill).includes("An arc made before divisions keeps its `team-` ids"));
    expect(oldNames).toEqual(["skill-data/arc-common"]);
    const newTeam = read("skill-data/arc-new-team");
    expect(newTeam).toContain("A team gets a manager of its own only when it outgrows a shared one, judged by how stretched you are, not by a count");
    expect(newTeam).toContain("it starts its workers with your division's id and founds no division, since a team holds none");
    expect(newTeam).toContain("Something every division needs, such as legal or security, is a division of its own");
    expect(newTeam).toContain("Player One's core Teams (`team_list`) are templates");
  });

  // Frank, 2026-11-13: a division clones in one step, as an independent copy
  // filled by the same agents.
  it("clones a division's shape and never its work, with the same agents and no link back", () => {
    const clone = read("skill-data/arc-clone-division");
    expect(clone).toContain("parent: arc-manager");
    // Started by the original's own manager, the new manager would sit inside the original.
    expect(clone).toContain("**As the manager whose division holds the original,** the main chat when it sits in the top division: add the new division's manager beside the original's");
    expect(clone).toContain("A clone copies the shape and never the work, is filled by the same agents, and keeps no link to what it came from.");
    expect(clone).toContain("**Never the work:** no task, request, decision, journal entry, research, memory or work in progress.");
    expect(clone).toContain("start each position with the agent that holds it in the original");
    expect(clone).toContain("**No link back:** nothing you copied names the original's labels, folders or files.");
    // Test arc of 2026-11-13: main founded the clone itself, so two sessions wrote in its folder.
    expect(clone).toContain("The new division's memory space is the main chat's to make, since only it holds `memory_system_create`");
    // The id comes with the start (`arcDivision`), so the new manager records its division and mints nothing.
    expect(clone).toContain("set your division up as `arc-new-team` says, under the id you were started with: write its line in `ARC.md`, its folder, its arc-repo area and its own `goal.md`, with the memory space your directive names");
    expect(read("skill-data/arc-manager")).toContain("`arc-clone-division`");
  });

  // Frank, 2026-11-13: an arc has a memory space, and each division may have its
  // own; agents keep their role's lessons in their own memory.
  it("gives the arc a memory space at setup, a division its own, and every directive the spaces it uses", () => {
    const setup = read("skill-data/arc-setup");
    expect(setup).toContain("**The arc's memory space.** Setup does not finish without one");
    expect(setup).toContain('connection_scope: "project", link_policy: "manage"');
    expect(setup).toContain("setup is not finished without it");
    expect(setup).toContain("the memory spaces it saves to and searches, each with the reason to check it; and the tone of the project");
    expect(read("skill-data/arc-new-team")).toContain("A division gets a memory space of its own when it is made");
    expect(read("skill-data/arc-new-team")).toContain("under a `## Memory` heading as in a brief, the memory spaces it saves to and searches, each by slug and Fold source with the reason to check it");
    expect(read("skill-data/arc-hand-down")).toContain("## Memory       each space to save to or search, by slug and Fold source, and the reason to check it");
    const common = read("skill-data/arc-common");
    expect(common).toContain("What you learn about your role goes in your own memory, which goes with you to every arc.");
    expect(common).toContain("a session pin will carry them later, and until then the directive does");
    expect(common).toContain("`save_memory({ target_slug })`");
  });

  it("gives each distinct role an agent of its own, at setup and whenever a manager staffs a position", () => {
    expect(read("skill-data/arc-setup")).toContain("Each distinct role gets an agent of its own");
    expect(read("skill-data/arc-new-team")).toContain("Each distinct role has an agent of its own, and an agent is reused only for the same role");
    expect(read("skill-data/arc-hand-down")).toContain("Each distinct role has an agent of its own");
  });

  // Frank, 2026-11-13: managers set each agent's model and effort on purpose,
  // from a model plan setup agrees with the operator; "obviously keep it small".
  it("has setup ask about models and token use and write the answer as the model plan in managers.md", () => {
    const setup = read("skill-data/arc-setup");
    expect(setup).toContain("which models or providers they prefer (`models` lists them), how much they will spend and any limit on tokens");
    expect(setup).toContain("then the model plan from the interview, which managers follow when they start an agent (`arc-hand-down`)");
    expect(setup).toContain("the answer and the model plan in `managers.md`");
    expect(read("skill-data/arc-overview")).toContain("The arc's model plan, which managers follow whenever they start an agent.");
  });

  it("has a manager take a started agent's model from the plan and choose its effort, with decide or a plan of its own where the plan is silent", () => {
    const handDown = read("skill-data/arc-hand-down");
    expect(handDown).toContain("**Set its model and effort on purpose.** The model plan in `managers.md`");
    expect(handDown).toContain("take the model from it, and choose the effort for the work");
    // `teammate` tells a session to leave both to routing unless its instructions name them.
    expect(handDown).toContain("in an arc the plan is that instruction, so name `model` and `effort` in the start call");
    expect(handDown).toContain("`auto` takes both, and needs a decision model connected, so a plan names Auto only then");
    expect(handDown).toContain("Where the plan does not settle the model, ask `decide` or make a plan of your own");
    expect(handDown).toContain("with no decision model connected `decide` returns a config error, so choose by your own reasoning and say why in the note");
    // The parameters it names are the ones a `teammate` start takes (runtime/src/agents/tools/teammate-tool.test.ts).
    expect(handDown).toContain("its `model` and `effort`, set on purpose (below)");
  });

  it("keeps one small Starting an agent checklist, with the model and effort one of its lines, that adding a manager points to instead of repeating", () => {
    const handDown = read("skill-data/arc-hand-down");
    const start = handDown.indexOf("Starting an agent\n");
    const end = handDown.indexOf("A result arrives\n");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const ticks = handDown.slice(start, end).split("\n").filter((line) => line.startsWith("- [ ] "));
    expect(ticks.length).toBeGreaterThanOrEqual(5);
    expect(ticks.length).toBeLessThanOrEqual(7);
    expect(ticks).toContain("- [ ] Its model from the model plan in `managers.md` and its effort chosen for the work; where the plan does not settle the model, `decide` or a plan of your own, recorded; all in the start call");
    expect(handDown).not.toContain("Starting a worker\n");
    const newTeam = read("skill-data/arc-new-team");
    expect(newTeam).toContain('- [ ] "Starting an agent" in `arc-hand-down` done for it');
    expect(newTeam).toContain("Its model comes from the model plan in `managers.md` and its effort is chosen for the work, both set in the start call (`arc-hand-down`).");
    // One rule on the model, not two that disagree.
    expect(newTeam).not.toContain("Leave the model to routing");
    expect(newTeam).toContain("a manager takes the strongest model the plan names");
    // A specialist that starts helpers reads the plan too.
    expect(newTeam).toContain("`managers.md` (a specialist: `workers.md`, and `managers.md` too when it starts helpers, for the model plan)");
    expect(read("skill-data/arc-clone-division")).toContain("its model and effort set as `arc-hand-down` says");
  });

  // Test arc of 2026-11-13 on the dev host (ombudsman, interview, divisions,
  // cloning, memory spaces): every check passed, with slips. The layout came in
  // the same message as the questions, the ombudsman acknowledged after it had
  // routed, a repeat from a second division had no rule, the stop woke sessions
  // that were done, and work-router sent a long project to Arc without the
  // pre-release warning.
  it("routes a long project to Arc only when the operator says build me an arc", () => {
    const work = read("skills/work-router");
    expect(work).toContain("only for an operator who says 'build me an arc'");
    expect(work).toMatch(/\*\*ARC\*\*: the operator says "build me an arc" → `arc-router`/);
    expect(work).toContain("Arc is pre-release: only those words lead here");
    expect(work).toContain("any other long project, however big, gets a job or helpers (JOB, ORCHESTRATE), and you do not mention Arc");
  });

  it("sends the interview's questions on their own, with the layout in a later message", () => {
    const setup = read("skill-data/arc-setup");
    expect(setup).toContain("Send the questions on their own and wait for the answers: the layout goes in the next message, never with the questions, even when the first message already describes the work.");
    expect(setup).toContain("- [ ] The interview's questions sent on their own");
  });

  it("has the ombudsman acknowledge first, send a repeat by division, and keep a report about the main chat out of it without operator_notify", () => {
    const ombudsman = read("skill-data/arc-ombudsman");
    expect(ombudsman).toContain("Your first call on a report is the acknowledgment, a line to the reporter with `teammate_send` giving it a new id, in a call of its own, before you read the register or write a file");
    expect(ombudsman).toContain("A repeat from another division goes to that division's manager with what the first one chose, once it has chosen; a repeat from the same division of a closed matter reopens it and goes a level higher");
    expect(ombudsman).toContain("When your role directive says you may not use `operator_notify`, a serious matter is raised to the main chat for the operator, and one about the main chat never goes there: write it in your own chat");
    expect(ombudsman).toContain("Status: open, routed, raised, for the operator or closed.");
    expect(ombudsman).toContain("A fault in what a manager wrote, such as two briefs that disagree, is a work question; a fault in how a manager works, such as ignoring reports, is yours.");
  });

  // Protocol test 3 (2026-11-16): a session whose turn waits for a slot read
  // `done`; the tree now says `queued`, and such a session is about to run.
  it("sends a stop to a session running or queued or with one under it, and none to one that is done with nothing running under it", () => {
    const stopping = read("skill-data/arc-stopping");
    expect(stopping).toContain("- [ ] The stop sent only to the sessions directly below you still on a task, read from `oc_subagents({ action: \"list\", below: 8 })`: a session whose row says `running` or `queued` (a message waiting for a free slot, so it is about to run), or that has such a row anywhere under it.");
    expect(stopping).toContain("One in any other state, `done` or `idle` included, with nothing running or queued under it, gets nothing, since a message only wakes it; with nothing below you running at all, say so to whoever asked and stop there.");
    expect(read("skill-data/arc-manager")).toContain("One shown as `queued` has a message waiting for a free slot on a busy instance: it will run, so a quiet `queued` session is no reason to nudge or replace it.");
  });

  // 2026-11-12, the operator: workers work together like an office, so a
  // manager keeps its staff told who else is on what, harnesses included.
  it("has a manager keep its staff told who else is on what, harnesses included, and as the work moves", () => {
    expect(read("skill-data/arc-manager")).toContain("**Keep your staff told who else is on what,**");
    const handDown = read("skill-data/arc-hand-down");
    expect(handDown).toContain("Who is working on what nearby, harnesses included, each by label");
    expect(handDown).toContain("**Keep them told as the work moves.**");
    expect(read("skill-data/arc-worker")).toContain("`oc_subagents({ action: \"list\", beside: true })` shows who is beside you now");
    expect(read("skill-data/arc-common")).toContain("A harness is messaged the same way, by its label, and its answer comes back to you.");
  });
});
