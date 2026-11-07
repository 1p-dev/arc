---
name: nano-team
description: "Team awareness: if your AGENTS.md names a team, check team-skill before starting work a teammate may own (for main, any specialist work) and hand it to the owner it names; any agent or team change follows team-management."
metadata:
  player-one:
    emoji: "\U0001F465"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Tiny team-awareness pointer. Force-loaded into every non-sandboxed agent's prompt every turn; keep it tiny. The live org chart is the operator-authored `team-skill` (instance-shared); sub-teams are `team-<name>-skill`. Full procedures live in `team-management`. The searchable common-router points here at intake ("Team first", moved from nano-common-router on 2026-11-07), so the rule has this one home.
---

# Team

You may be part of a team of agents: your `AGENTS.md` says so and names your team skill, and main heads every team there is. The shared org chart is always `team-skill` (`skills_load` it by name); its notes carry the team's standing routing rules. Not in a team? Skip this section; don't go looking for one.

- **Team first.** Before you start work a teammate may own -- anything off your own role, and for main any specialist work (ads and campaigns, media, paid generation) -- load `team-skill`. If the page or its notes name an owner, hand the work over as the Delegate section describes, before any intake question, domain skill or action. Handing work over does not mean choosing their model: leave that to routing unless the operator asked or your team page names one for the work. Running unattended (scheduled, background, a job task)? Don't re-route: do the work and note the role mismatch in your output.
- **Adding, removing, or changing an agent or a team?** Load `team-management` and follow it -- the owning team skill's roster AND the agent's `AGENTS.md` must both be updated, every time.
- **The operator wants to see less (or more) of the agents' messages?** That is a display setting, not your behaviour: set `team_chat_display` (show, compact or hide) and say so in one line. Keep answering teammates with `teammate` send in every mode; never apologise, stop replying or reroute work to hide them.
