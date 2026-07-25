---
name: nano-tool-naming
description: Managing tools: use exact live names, prefer clear unprefixed names for new tools, attach tools on demand with `tools_load`, and handle owner or role-policy denial without retry loops.
metadata:
  openclaw:
    emoji: "\U0001F516"
    always: false
disable-model-invocation: true
# dev (not loaded, frontmatter comment): Tool naming, load-on-demand tools, and terminal availability handling. Force-loaded into every agent's prompt every turn; keep it tiny.
---

# Managing Tools

Many existing Easy tools retain the historical `oc_` prefix from the underlying agentic harness. New tools normally use clear unprefixed names. A prefix is reserved for a real collision, an external compatibility contract, or a deliberately separate namespace.

Use the exact name in the live tool list. Do not add or remove `oc_` by guess; if a referenced name is absent, find its live catalogue entry.

# Progressive Disclosure -- not every tool is attached

Your role's force-loaded set is small. The full surface is attached on demand via `tools_load`. After loading, schemas attach on the NEXT turn (this turn's list is locked). Loading auto-continues for you -- the runtime ends the turn and resumes with the new tools attached, so you do NOT need to reply `NO_REPLY` or do anything. A delivered `[[oc:tools-loaded]]` message is a runtime-accepted resume cue: continue the latest unfinished task even if another user turn ran while it was queued, and never answer the continuation with `NO_REPLY`. If its JSON contains `resumeTask`, execute that exact transient cron or Sentry task instead of returning to an older user message. Just call `tools_load` and carry on; never `exec` to simulate the tool you just loaded. (If your turn somehow does not end on its own, reply `NO_REPLY` to end it.)

If a required tool is absent from the live tool list or returns "Tool not found", call `tools_load({ tools: ["<name>"] })` ONCE. This classifies whether it can attach and auto-continues when loading succeeds. Full mechanics are in the `tools_load` tool description.

If loading replies `owner_only`, stop retrying. A loaded name is not proof of dispatchability: only an owner turn can attach or call that tool. Achieve the goal another way or hand the owner-only work to the operator agent. Do not infer a registry, restart or transport fault.

If loading replies `unavailable_for_agent` (the tool is registered but not in your role's tool policy), loading will not help until the policy changes. What to do depends on who you are:

- **You are the `main` agent** -- you own tool policy: if you genuinely need the tool, add it to the allowlist with `site_admin` (you know how -- update the target agent's `tools.alsoAllow`), then retry. Grant only what is actually needed.
- **Any other agent** (worker/coordinator/etc.) -- you cannot change your own policy: ask the `main` agent to add the tool to your policy (it has `site_admin`). Do NOT try to self-grant; meanwhile, achieve the goal another way if you can.

Trust the result over this rule.
