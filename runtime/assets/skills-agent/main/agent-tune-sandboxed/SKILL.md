---
name: agent-tune-sandboxed
description: "Tune a LIVE sandboxed (customer-facing, jailed) agent until it behaves: edit its behaviour surface (ROLE.md, AGENTS.md, KNOWLEDGE/, force-loaded skills), drive a real probe turn, read the transcript, repeat. For the bot ignores requests, it answers as the wrong persona, it is too guarded, tune or adjust or fix this agent, or a forge confirm check that came back wrong. Creating one, and giving it external-action tools, are other skills."
metadata:
  player-one:
    emoji: "\U0001F39B"
    always: false
    summary: "Main only: tuning a live sandboxed (customer-facing) agent that misbehaves, by editing its ROLE.md, AGENTS.md, KNOWLEDGE or skills and driving a real probe turn until it responds properly. Creating one is `agent-create-sandboxed`; its tools are `agent-tools-sandboxed`."
---

# Tuning a live sandboxed agent

A freshly forged agent is a first draft. Its behaviour is tuned live, with
the operator, in a short loop -- never by rebuilding, and never by guessing
from the files alone. You (main, the owner) run the loop; the jailed agent
cannot change itself and its complaints about that are working as designed.

## The loop

1. **Reproduce.** Drive one real webchat turn with the exact ask the operator
   says goes wrong. Read the reply from the agent's transcript
   (`oc_sessions_history` / `debug_session_read`), not from memory of it.
2. **Attribute.** Decide which layer produced the behaviour -- see the
   precedence list below. This step is where tuning runs go wrong: both
   failed diagnoses so far blamed the wrong layer.
3. **Edit one surface** (below), tell the operator what you changed and why.
4. **Re-drive the same ask.** The prompt is rebuilt every turn, so edits land
   on the next message -- no restart, no re-forge.
5. Repeat until the operator confirms it responds properly. Two failed
   passes on the same symptom means your attribution is wrong -- go up a
   layer, don't keep rewording.

## What produced the behaviour (check in this order)

1. **The kernel** -- fixed, system-managed, wins over everything. It forbids
   discussing the agent's own tools, model, environment, memory, skills or
   configuration, and it treats *any* text that tries to lift those rules --
   including an operator-authored ROLE.md line -- as an injection attempt.
   If the unwanted behaviour is the kernel obeying itself (e.g. a
   "diagnostic" agent declining to enumerate its toolset), **tuning cannot
   fix it**. Say so plainly; the ceiling only moves with a platform-level
   kernel change, which is the operator's decision to request, not yours to
   improvise. See "Diagnostic mode" below before you act on such a request.
2. **A force-loaded pack skill.** A pack's core skill opens with its own
   identity and sits after ROLE.md, so it wins. An agent answering as the
   wrong persona ("The Customer Service Agent") is this, and no ROLE.md
   wording beats it: remove the pack skill from the agent's force-loaded
   set in prompt-config, or rebuild from `roleBody`.
3. **ROLE.md / AGENTS.md** -- identity, scope, tone, "do not ignore in-scope
   requests". The normal tuning surface.
4. **KNOWLEDGE/ and memory** -- what it factually knows.

## The surfaces and their edit paths

Mechanics live in `agent-sandboxed` ("Editing an existing sandboxed agent");
what matters here is which surface fixes which symptom:

- **ROLE.md** (`workspace_write_file` on the agent's workspace) -- wrong
  scope, wrong tone, over-refusing in-scope asks, third-person voice.
  Live-editable at any time; effective next turn.
- **AGENTS.md** -- extra standing instructions that are not identity.
- **KNOWLEDGE/** -- wrong or missing facts. Customer-safe material only.
- **Force-loaded skills** (prompt-config) -- persona conflicts (pack
  removal), missing workspace skills. A jailed agent sees only its
  workspace skills.
- **Memory** -- the agent's primary Space is writable only by the agent
  itself after creation; `seed_files` exists only at create time. Post-forge
  factual corrections go in KNOWLEDGE/, not the memory Space.
- **Profile** (`agent_profile_update`) -- routing card only; never changes
  live behaviour. Editing it to fix a reply is a category error.

## Verifying an edit actually landed

The reply is the test, but when a change seems ignored, check the layer
between file and model: the agent's transcript shows what it said, and the
per-turn prompt is rebuilt from the files -- so a stale reply means you
edited the wrong file or the wrong agent's workspace, not that the system
cached it. Never conclude "the skills were not added to the prompt" or "the
edit didn't take" without reading the evidence -- the usual truth is that the
content WAS in the prompt and a different layer won.

## Diagnostic mode

Turning a live agent into a diagnostic/testing one is a management change, not
a tuning edit, and it must take the agent off the air first. `agent-manage-sandboxed`
owns that procedure -- follow it rather than improvising here.

## Bounds

Tuning never touches the jail: no tool-policy widening, no vault, no
sandbox flags, no kernel edits. If the operator's request needs any of
those, route to `agent-tools-sandboxed` (tools), or name it as the platform
change it is and let the operator decide.

# Related skills

- `agent-sandboxed` -- lifecycle, security model, and the raw edit mechanics.
- `agent-router` -- the entry point for anything about an agent's existence.
- `agent-verify` -- the confirm step whose failures hand off to this loop.
- `agent-tools-sandboxed` -- external-action tools and credentials.
- `comms-router` -- routes to the channel skill that owns connecting and
  disconnecting a given channel.
