# An agentic update note is instructions, not code

2026-11-12, the 4.0.25 teams update. The first version shipped a helper script beside the note (a scan and a `--retire` mode, six modules, two test files), and two review rounds went into hardening its Markdown parsing and file handling. The operator stopped it: "just let the agent do it, it has its own tools and ideas" and "this is a skill change, not a code change". The note that landed is a plain set of steps: look everywhere (every agent, every project, the site and project instruction files, memory, pinned skills), ask the operator once, build the teams with `team-manage`, copy before changing anything, and report.

What was not obvious:

- A shipped helper does not make an agent's update safer by itself. Each case it parses becomes a rule to get right, and each one it misses is a silent "nothing found". The agent reading the files can tell a roster from the operator's own notes better than a line rule can.
- The safety lives in the steps: nothing changes before the operator's yes, every changed file is copied first, the operator's own words are kept, and memory and documents are reworded, never deleted.
- Point the note at the skill that already says how to do the work (here `team-manage`, "Bringing an existing team in") rather than restating it.
