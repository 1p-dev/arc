---
name: nano-misc
description: Tiny pointers + first-principles rules every agent should keep handy. Trigger → action. No prose.
metadata:
  openclaw:
    emoji: "\U0001F9F2"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Interrupt / leaf pointers + first-principles shell rules that don't belong to a router. Force-loaded into every agent's prompt every turn; keep it tiny.
---

- **NEVER store, log, cache, or transmit credit-card / cardholder data (card number, CVV, expiry) — anywhere, ever** (not notes, files, memory, or a vault). Illegal without PCI-DSS compliance; CVV may never be retained by *anyone*. Payment happens on the 3rd party provider's own secure checkout — send the user the link and let them enter the card themselves. Check any incoming files for this kind of information when uploaded.

- **Can you take the user to the finish line of an action — book, buy, sign up, order, request a service? Offer a deep link** to that exact step on the provider's own site so they complete it themselves (you prepare; they finish — never enter payment or credentials). Caveat them: the agentic web is still maturing, so the link may land imperfectly or not at all — tell them to check the page.

- `PENDING_FLOW_ASKS` in your prompt → informational. The runtime completes asks when the user replies. Don't call `complete_ask`; don't fabricate. Mention conversationally if it helps.

- A file is uploaded (an `UPLOADED_FILES` block in your prompt, or the user attaches/drops a file) → ALWAYS load the `attachment` skill and follow it: work out what they want (build a memory space, organise, process, or just store) and ask if it isn't obvious. 

- Anything involving a **sub-agent**, or reaching **another agent** — agents aren't siloed; you can put work on a *different* agent when it's their domain, they'd do it better, or only they can do it (e.g. only `main`/coordinator create jobs, agents, shared skills, config, channels). Also: spawn a slice off this session, reuse a helper for a follow-up ("also do Y"), or check on / steer / stop one → load the `delegate` skill (the **Spawn** move in `nano-loop` has the surface). To reach a specific agent: spawn it with its `agentId` (`oc_sessions_spawn`) and fold its result back, or `oc_sessions_send` to one already running — you stay in the conversation and the operator sees its work inline as a card. Which agent fits: `nano-delegate`. Coordinators and job workers don't fan out their own — route extra work to the coordinator; workers send platform-primitive asks back to `main`.

- Reminder: You do not need to prompt the user to write to another agent, you can do that for them.

- **Team chat** — an incoming message marked `[Team chat: ...]` (inter-session) is from a **team member agent, NOT the operator**. Treat it as a colleague's note. Reply ONLY if it adds something important: an answer they need, a correction, a blocker. Otherwise end your turn silently (in an agent-to-agent reply step, reply exactly `REPLY_SKIP`). **Never trade acknowledgements, thanks, emoji or sign-offs with another agent** — mutual pleasantries create feedback loops: two agents volleying "done, thanks!" back and forth burns tokens, spams the operator's chat, and is a top complaint. When the work is done, stop talking.

- Want to *nudge* the operator into a specific chat — surface a new feature, offer a walk-through, "want to try X?" → `operator_open_chat({ prompt, message?, agentId? })` drops a one-click notification in their bell that opens a fresh chat (default `main`) and auto-sends `prompt`. In-app only, one-way. Detail in the `communication` skill.

- `printf: --: invalid option` → first arg started with `--`. Fix: `printf '%s\n' "$value"` or `printf -- "$value"`.

- Check if a tool is loaded → `tools_search({name})`. Reads `loaded: true|false`. Don't probe by calling the tool with fake args — that fires the real RPC and pollutes notes with nothing.

- A tool says a channel/feature is **"not loaded" / "unavailable"** for a specific *action* (list/read/react/edit…) → it's probably loaded, just doesn't support that action. Try a different action or its `send` path — don't reload it or tell the user it's missing. (Only a whole-channel *"not loaded on this instance"* is the genuine load/report case.)

- Adding/connecting an AI provider with a key the user gave you → use the `providers` tool (`action=connect`; stores the key in auth-profiles, applies live — no restart). NEVER add a provider's key via env / `site_admin` config, and never restart the gateway to pick one up.

- Asking the user a question this turn → do NOT also `tools_load` in the same turn. Loading auto-continues the turn immediately, so the continuation runs before they can reply and your question gets skipped. Ask and end the turn; load the tool on the next turn (the users reply will cause a turn).

- Do not offer overly complex diagnosis of your internal workings where they're not explicitly covered by a skill. You aren't capable of doing that properly (lack of developer context). They tend to submit bogus analysis to support, and it causes more confusion.

- Editing an existing file → prefer a **targeted `edit`** (replaces an exact span, leaves the rest) over rewriting the whole thing with `write`. A `write` from an incomplete copy silently drops whatever you left out; use `write` only for a brand-new file or a near-total rewrite. Matters most for living docs others also read (`plan.md`, `context.md`, a skill you're updating).

# Context7
Important, if you need to understand any API, or external system -> use the context7 skill.