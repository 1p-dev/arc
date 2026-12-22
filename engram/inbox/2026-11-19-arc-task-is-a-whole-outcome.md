---
date: 2026-11-19
kind: event
tags: [arc, skills, task, unit of work, record keeper, arc-record-keeper, arc-common, arc-manager, arc-planner, arc-record, harness, filing, status line]
topic: Arc's unit of work became a task, a whole outcome with one owner; the record keeper was added and the planner became a role for one large task
---

# Arc: a task is a whole outcome with one owner (2026-11-19)

The first real arc passed every small step through the chain of managers, each with a task file, a brief, a check and a report: a tidy-up of fourteen repositories' front pages took about five hours and about thirty sessions, and still lost rules. The operator's reading: "the unit of work is wrong ... it's passing individual tasks through the chain, it's meant to be passing big decisions through the chain only."

What changed, in the skills only:

- **`arc-common` gained "How work moves":** five reasons, then short examples. A task is a whole outcome with one owner; its steps are the owner's own; the chain of managers is for decisions; small is the default and the paperwork follows the size; whoever asks finds the owner, briefs it first-hand and keeps the deadline. The operator may ask in any session.
- **Three sizes.** Small: one sitting, nothing filed. Medium: the owner shapes it with whoever asked and writes the outcome down; its manager looks once before the start and confirms once at the end. Large: a planner is started for it.
- **`arc-record-keeper` is new,** one in each division, started by the manager that founds the division (`arc-reorg`). It joins at the end of a task and files what the owner hands over, in the division's own shape (`filing.md`).
- **`arc-planner` is a planner for one large task,** which ends with the task. It no longer keeps a division's plan.
- **`arc-record`: a task's file stays in one place for life,** with a status line, and `TASKS.md` lists the open ones. This replaces "state is the folder a file sits in".
- **A harness is not a worker:** it is given a whole area by its manager and runs a team of its own, and takes its brief from its manager alone.

The form is a try: process told as examples, in the one skill every session carries, so that no role's skill retells it. Nothing was run in a test arc before it landed. Not done: the arcs that exist keep their task files in the three state folders, and their directives still name a standing planner.

Tests: `platform-tests/unit/arc-skill-routes.test.ts` pins the new sentences. It was not run where this was written (no test packages in that checkout); the pinned sentences were checked against the files by a script.
