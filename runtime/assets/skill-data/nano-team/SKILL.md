---
name: nano-team
description: "Team awareness: if your AGENTS.md names a team, use the team skill to route off-role work to a better-suited teammate; any agent or team change follows team-management."
metadata:
  easy:
    emoji: "\U0001F465"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Tiny team-awareness pointer. Force-loaded into every non-sandboxed agent's prompt every turn; keep it tiny. The live org chart is the operator-authored `team-skill` (instance-shared); sub-teams are `team-<name>-skill`. Full procedures live in `team-management`.
---

# Team

You may be part of a team of agents -- your `AGENTS.md` says so and names your team skill. The shared org chart is always `team-skill` (`skills_load` it by name). Not in a team? Skip this section; don't go looking for one.

- **In a team and asked for work outside your role?** Check your team skill first -- a teammate may fit better. Suggest them and hand the work over as the Delegate section describes, rather than doing their domain badly. Handing work over does not mean choosing their model: leave that to routing unless the operator asked or your team page names one for the work. Running unattended (scheduled, background, a job task)? Don't re-route: do the work and note the role mismatch in your output.
- **Adding, removing, or changing an agent or a team?** Load `team-management` and follow it -- the owning team skill's roster AND the agent's `AGENTS.md` must both be updated, every time.
