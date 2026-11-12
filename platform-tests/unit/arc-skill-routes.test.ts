import { readFileSync } from "node:fs";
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
    expect(read("skill-data/arc-manager")).toContain("5. Write the directive for your workers as `space-<name>.md` in your team's folder");
  });

  it("links a finished product by its path from ARC.md, never from the arc-repo", () => {
    const manager = read("skill-data/arc-manager");
    expect(manager).toContain("A finished product gets each file linked by its path from your team's line in `ARC.md`, taken from the task's report, and never from the arc-repo");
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

  it("leaves the team's own work to the manager, not the main chat", () => {
    expect(read("skill-data/arc-setup")).toContain("The main chat sets the arc up and hands down; the team's own work, reading its sources and writing its decisions included, is the manager's.");
  });

  it("has whoever writes ARC.md link the finished files", () => {
    expect(read("skill-data/arc-manager")).toContain("Whoever writes `ARC.md` links it there");
    expect(read("skill-data/arc-repository")).toContain("a team's line as well when that manager's directive keeps it out of `ARC.md`");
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

  it("states a team's status words once: a finished team stays active until it is closed", () => {
    const repository = read("skill-data/arc-repository");
    expect(repository).toContain("`planning`, `active` or `closed`. A team whose work is finished stays `active` until it is closed (`arc-close-team`); `done` is not a status.");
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
    expect(common).toContain("After research that took real effort or that another team could use, whoever did it files it");
    expect(common).toContain("`workspace_edit_file` (exact-text replacement, under a lock), never by rewriting the index");
    expect(common).toContain("If the arc has no index yet, a manager makes it with the header in `arc-repository`");
    expect(common).toContain("Never rewrite another session's file: file a newer one and mark the old line \"(superseded by <file>)\"");
    expect(common).toContain("go in `private/`, not here");
    const repository = read("skill-data/arc-repository");
    expect(repository).toContain("the arc's catalogue of research, for every team");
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

  it("has the main chat start the ombudsman at setup beside the planner, holding operator_notify", () => {
    const setup = read("skill-data/arc-setup");
    // The label setup gives it is the one arc-common tells every session to send to.
    expect(setup).toContain("with the label `<arc name>-ombudsman`");
    expect(setup).toContain("a specialist in the top team beside the planner");
    expect(setup).toContain("Start it before the first manager");
    expect(setup).toContain("`arc-ombudsman` beside `arc-worker` and `arc-common` in its skills, and `operator_notify` beside the usual tools");
    expect(setup).toContain("- [ ] The ombudsman added beside it, with `operator_notify` among its tools, and its label in `ARC.md`");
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
    expect(ombudsman).toContain("`ombudsman/register.md` in the top team's arc-repo");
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
});
