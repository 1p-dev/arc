# Test arc 9: four skill fixes, a line each

2026-11-12. Test arc 9 on dev-host (write-up: `.local/arc-build/arc-run-9.md`, with `arc-run-8.md` before it) found four gaps, fixed in skills only (ab0fc27351), with `platform-tests/unit/arc-skill-routes.test.ts` pinning each.

- **The channel test was sent, not offered.** In runs 8 and 9 `arc-setup` had main call `operator_channel_config test telegram` 49 s into the chat, before the operator could decline. `arc-setup` now says to offer the test and send it only on a yes. How the arc reaches the operator is otherwise unchanged (ask here, a timer, then `operator_notify`; an internal plan).
- **"A few files" was read loosely.** Main, the manager and the worker each read all six files of the space and nobody sent an agent. Frank's step 2 in `arc-manager` keeps its sentence and gains one clause: "a few" means about five or fewer. `arc-common` adds that once a space has its `space-<name>.md` directive, sessions work from it and open a source only when their task needs that file. The line went in `arc-common`, not step 5, so Frank's checklist is changed only by the one clause.
- **Main did the manager's work** (read the sources, wrote five decisions, settled two event rules). `arc-setup` now says: the main chat sets the arc up and hands down; the team's own work, reading its sources and writing its decisions included, is the manager's.
- **Nobody linked the finished files from `ARC.md`**, because main's directive told its manager not to touch `ARC.md`, while `arc-manager` puts the link on the manager's team line. The rule is now: whoever writes `ARC.md` links it, the manager by default (`arc-new-team`, `arc-repository`), or the main chat when a directive keeps the manager out, with the manager reporting the finished paths up. `arc-manager` and `arc-repository` both say so.

Frank's standing rules for this round: skills before code, and the simpler fix over an engineered one, so each edit is a line or two.
