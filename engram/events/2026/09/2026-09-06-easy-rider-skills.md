# Sidekick skills: desktop-router, sidekick-use, sidekick-setup (2026-09-06)

Item 4 of the Player One-side list in an internal plan and item 7 of an internal plan. Written against the landed gateway code, not against the plan, so every fact in `sidekick-use` has a module behind it. Nothing committed or deployed; the operator reviews.

## What drove it

An agent on dev-host, asked to run a command on the operator's own computer, went to the raw `nodes` tool: `run` with `system.run`, then `invoke shell.run` without a `runId`, and failed. Nothing in the prompt named `exec` with `host: "node"` as the way, so the model reached for the tool whose name matched the noun. The skills exist to make the right path the obvious one, and all three say the `nodes` tool is not it.

## What was added

- `runtime/assets/skills/desktop-router/SKILL.md` -- one screen, `tier: core`, reached from `nano-common-router`. Splits "act on a computer that is already connected" (`sidekick-use`) from "get one connected" (`sidekick-setup`), and states the `exec host=node` rule plus the `nodes`-tool correction once.
- `runtime/assets/skill-data/sidekick-use/SKILL.md` -- the operating manual: the standing `[Sidekick on <name>: <Mode>, <shell>]` line, the call shape and its `shell` / `node` / `workdir` parameters, the shell that persists per chat with its idle timeout and restart notices, every field the result carries, inline `vault:{id}` references with exact-match scrubbing and the "no `player-one-vault` wrapper" rule, the three output limits with the truncation marker and `process log` paging, the four refusals by their real text, and what Full access is not (no sandbox). Three worked examples carry real result text.
- `runtime/assets/skill-data/sidekick-setup/SKILL.md` -- install, Add connection, instance URL, Sign in with browser, the "Connect Sidekick on <computer>?" approval, then the mode. Windows now, macOS later. The download link is a marked placeholder: there is no public URL, so the answer is "ask the operator".
- One bullet in `runtime/assets/skill-data/nano-common-router/SKILL.md`, beside the browser-work bullet: +120 bytes to the force-loaded router.

## Decisions worth keeping

**The router is `tier: core`, the two detail skills are children.** Same shape as `vault-router` over `vault-use`: a core router in `skills/` is enabled by skills-sync and reachable by search, while a child in `skill-data/` is excluded from search and reached only by name from its parent. Tier `core` does not itself cost prompt bytes here (hinted names come from prompt-config, and the harness's own skills block is suppressed), so the only prompt cost of this work is the router bullet.

**Honesty about Full access is part of the skill, not a footnote.** The mode is the person's own machine with no sandbox, and the local gate is the only boundary. The skill says so and tells the agent to say so when asked, because an agent that implies isolation is making a promise the product does not keep.

**The paging advice names which limit cut the stream.** The marker distinguishes the shown budget (page it), the retention budget (it expired) and the companion's own cap (those bytes never crossed the wire). The skill repeats that split, because "no session found" after 30 minutes reads as an invented id and invites re-running a command that already changed someone's computer.

## Also changed

`runtime/assets/skill-data/vault-use/SKILL.md`, one paragraph: it said local Vault authority "is unavailable to commands running on a remote Linux or Windows host", which is still true for SSH and the headless node host but not for a Sidekick computer declaring `vault.substitute`. The paragraph now keeps the SSH and node-host limit and names the Sidekick exception, pointing at `sidekick-use` for the rules. Made with `skill-first-principles` loaded, as the shipped-skill rule requires.

## Not done

- The download URL. `sidekick-setup` carries a `DOWNLOAD-URL-PLACEHOLDER` comment; replace it when a published link exists.
- Observe and Control. Both skills describe Off and Full access only, which is what ships; the mode table gains rows when those land.
