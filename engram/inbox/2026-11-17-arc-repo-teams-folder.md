---
date: 2026-11-17
kind: event
tags: [arc, skills, arc-record, arc-team-room, arc-reorg, arc-setup, arc-repo, teams folder, remote teams, pointer, .keep, inbox, ARC.md, team name, code versus skill, git empty directory, commit date, review, pins, arc-skill-routes]
topic: An arc-repo's teams/ folder for remote teams' messaging, as it landed in four Arc skills on its third pass, what two reviews against git and the other Arc skills changed on the way, and what is still open
---

# An arc-repo's `teams/` folder, for remote teams only (2026-11-17)

Frank's ruling is the second entry of an internal plan: at an arc-repo's root, `teams/` holds a folder for each team that works in it, named as everyone names it, and the folders are the list of teams. A team's folder holds quick pointers, each linking to a task, request or decision that stays in its division, and an agent on the receiving team removes a pointer once seen. Each division's `inbox/` stays as it was. Frank: "this mechanism is used for remote messaging of teams only", so it is taught in `arc-team-room`, and a repo no remote team works in has no `teams/`.

## What landed

Planning's folder `.local/arc-build/skills-teams/` (four SKILL.md and `teams.diff`), on its third pass, applied clean on main. The Arc rename's sweep (81637fe622) changed arc-setup on another line and none of the other three, so nothing was merged by hand, and the experimental line is in all four as before.

- **`arc-record`**: an arc-repo is "a git repository of divisions, with nothing beside them but its README and, where it is shared with remote teams, a `teams/` folder of quick pointers", where it said "divisions and nothing else". The tree gains `teams/<team>/  remote teams only: quick pointers`, and the repo's README is "what the repo is, pointing to teams/ where there is one", no longer a list of owners. The `ARC.md` bullet opens with "where the arc works with remote teams, the name this arc's team goes by". "Who writes" gains a `teams/` line: a manager writing to another team adds its pointers, the room that pulls removes its own team's once seen, each committed and pushed. The commit checklist asks for "the name the arc goes by": its team's name where it has remote teams, otherwise the person whose arc it is.
- **`arc-team-room`**: a division's owner is the team whose arc runs it, named as its folder in `teams/` is named. A team's folder is kept in git by an empty `.keep`. A pointer is one file, named after what it points to, such as `<id>.md`. Since a seen pointer is removed, any file beside `.keep` is unseen, and the room that pulls the repo lists its own team's folder after each pull. "Starting a room" has the manager put the team's name in `ARC.md` and create the team's folder with its `.keep`; "The room wakes" lists the folder, passes each pointer on, then removes, commits and pushes; a new checklist, "Writing to another team, as a manager".
- **`arc-reorg`**: two repos merge with their `teams/` folders too, one team's two folders becoming one; a division moved to a shared repo has its owning team with a folder in that repo's `teams/`, where the line named the owner on the repo's README.
- **`arc-setup`**: the `ARC.md` line adds, "where colleagues work on it, the name the arc's team goes by".
- **`docs/technical/subsystems/arc.md`**: the same, in the record's paragraph, the team room's row and the "Working with colleagues" line.
- **One pin changed** in `platform-tests/unit/arc-skill-routes.test.ts`: arc-record's commit checklist line. No pin was added for the new rule.

It is skills only. No runtime or UI code reads an arc-repo's layout, so there is no code to keep in step. oxfmt has nothing to say about the skills or the doc: `runtime/assets/` is in its ignore list, and `docs/` at the repo's root is outside the runtime package (it refuses a path with `..`). Run from the repo's root with the runtime's config it reports the pin file as unformatted on main's copy and on the changed one alike, so it does not cover `platform-tests/` that way either.

## Three passes, and what each review caught

Each pass had one independent read against git, the code and the other Arc skills, and the coordinator held the push twice.

**The first pass** changed arc-record and arc-team-room only.

- **Git keeps no empty folder,** so "the folders are the list of teams" failed once a team's last pointer was removed, and a new team's folder could not be pushed. Answered with a `.keep`.
- **The old convention was still stated elsewhere:** arc-reorg's "Its owner on the new repo's README", and "divisions and nothing else" in arc-record and the doc.
- **Steps nobody was told to do:** nothing created a team's folder or wrote the team's name into `ARC.md`, and the new checklist named no actor.
- Also: "by when it last changed" meant a folder's time on disk, which a pull sets; a pointer's form was unstated, so two arcs could meet in one file; "The owner's arc empties it" had moved under the `teams/` bullet.

**The second pass** added arc-reorg and answered those, with a time check: the folder's last commit, `git log -1 --format=%cI -- teams/<team>`, against the time the room last looked.

- **A local arc has no team name.** arc-record's commit checklist, which every arc uses, asked for "the name your arc's team goes by (`ARC.md`)", and `ARC.md` holds one only where the arc works with remote teams. This held the push. Answered with the fallback to the person whose arc it is.
- **A commit's date is when it was made, not when it arrived.** A pointer committed before the room's last look and pushed after it read as old, and so did one from a machine whose clock runs behind. Answered by dropping the time: a seen pointer is removed, so whatever is in the folder beside `.keep` is unseen.
- Also: a removal had no commit or push step and `teams/` no writer in "Who writes"; every room of the arc would have read the folder, since the step lacked "if it pulls this repo"; "Write only in the divisions your arc owns" read as forbidding a pointer.

**The third pass** added arc-setup. Its review found all seventeen earlier points answered and nothing that blocks.

## What is still open, for ARC PLANNING

- **A pointer names no division.** It sits in a team's folder, and "The room wakes" passes each "to the manager it concerns". In an arc of several divisions the room has to work that out from what the pointer links to, and the pointer is then removed.
- **Smaller:** "Starting a room" has a manager create `.keep` in `teams/`, where "in `teams/` only pointers" and the "Who writes" line name pointers alone; arc-reorg's line for a division moved to a shared repo asks for "a folder" with no `.keep` and no word of `arc-team-room`, so a manager without that skill makes a folder git drops; a room whose own push is refused is told to ask "the room that pulls", which is itself; nobody is named to write the README's pointer to `teams/`.

Checked and correct in every pass: `sharing` ships, the bell rings after two minutes (`PERMISSION_REQUEST_BELL_AFTER_MS`), the card stays answerable for thirty (`PERMISSION_APPROVAL_WINDOW_MS`), `timer` is one-shot or at most ten repeats, which is why the room sets it again at each wake, every skill named in backticks ships, and an arc with no remote teams can follow arc-record, arc-reorg and arc-setup as written, since each new line is conditional.
