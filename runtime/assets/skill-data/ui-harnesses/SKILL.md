---
name: ui-harnesses
description: "The Admin Harnesses page (/admin/harnesses): a tab for each coding harness Arc runs, Claude Code and Codex first, with the accounts it draws on and which are cooling, what it does at a limit, its model, and its live sessions. Load when the operator asks why a coding session waits or stopped, which account Claude Code or Codex is using, what happens when an account reaches its limit, or wants a harness to wait instead of switching account."
tags: [harnesses, harness, claude-code, codex, coding-harness, coding-session, pool, accounts, cooling, cooldown, clear-cooldown, resting, limit, at-a-limit, switch-account, wait, fall-over, fallover, on-limit, waiting, sticky-account, model, sessions, usage-limit]
parent: ui-admin
metadata:
  player-one:
    emoji: "🧰"
disable-model-invocation: true
---

# Admin → Harnesses

The page is **Harnesses**; its route is `/admin/harnesses`, and the Admin menu lists it under AI Providers, right after Accounts. A harness is a coding tool Arc runs for an agent: Claude Code and Codex each get a tab (`/admin/harnesses` opens Claude Code, `/admin/harnesses/codex` Codex), and another harness gets a tab once the routing table has a rule for it (`/admin/harnesses/<name>`). The page owns no data of its own: a harness's pool is the routing rule for that harness plus the accounts Accounts has placed for chat, and an account cooling is the runtime's own cooldown: Arc's skills and the runtime's logs call the same state "resting", but the page and Accounts say **Cooling**, so say that to the operator. Talk to the operator about "the accounts Claude Code uses" and "what it does when one runs out", not rules or scopes.

Each tab is four sections, in this order:

- **Accounts** -- the pool: the accounts the harness may use, for each provider its models name, in the order Arc tries them: the order Accounts lists them, except that a cooling account moves to the end until its cooldown ends, so a cooling account can sit lower here than its number on Accounts. Each row says the account's name (as Accounts names it), whether it is **In your plan** or **Pay per use** (a key that can add to a bill), and **Ready** or, while it is cooling, a red **Cooling 2h 44m**, as on Accounts, with when it comes back. An account cooling for a usage limit says which ("Weekly usage limit reached") and has **Clear cooldown**, which lifts that one account's cooldown; an account paused for a moment after failed requests shows Cooling with no reason and no button, and comes back by itself. The section's count reads "2 accounts, 1 cooling". A row also says how many of the harness's sessions are on it. Two providers in one pool each get their own list. A session uses a **Pay per use** account only while no account **In your plan** can serve it, and goes back to one in the plan as soon as one can. **Manage accounts** goes to Accounts: adding, turning off and ordering accounts are done there, never here.
- **At a limit** -- **Switch account** or **Wait**. Switch account moves a session to the next account that is free, and when every account is cooling it waits for the first to come back. Wait keeps the session on its account and waits for it to come back, even when another account is free. It saves at once, into the harness's rule, and needs the rule to exist: until the operator has chosen a model for the harness it cannot be chosen: the control is held, with a line saying so, and the harness switches account. While sessions are waiting, a notice above it says how many and when the first returns.
- **Model** -- the harness's model chain, on the same routing list as an agent's Models tab: the first model is what the harness runs on, and each model's provider brings its accounts into the pool above. **Add a model**, drag, effort and **Apply** or **Discard** work as they do there. A rule that picks its models some other way (a named list, a role, a need, Auto) is read here and edited in Advanced Routing. With no rule, the harness runs on its default model until the operator chooses one.
- **Sessions** -- the harness's coding sessions, newest activity first (twelve, then **Show all**): the session's label, what it is doing (**Working**, **Idle**, **Waiting for an account**, **Cut off** when a turn was running as the runtime stopped, **Stopped**, or **Needs attention** after an error), the account it is on (**No account yet** until its first request is served, and again after a runtime restart; always, for a session on the harness's own login: one Arc started when it held no account in your plan for that harness, or one started before Arc routed harnesses, keeps that login for its life), when its account returns while it waits, and when it was last active. A row opens the session's chat.

The page reads again when an account starts cooling or is cleared, every fifteen seconds while it is open, and just after a cooldown or wait ends by the clock. A failed read keeps the last answer on screen with **Try again**.

## Acting on this page

- **At a limit** is the harness's routing rule (the `routing` tool, scope `harness:<name>`): `set_rule` with `onLimit` of `fallover` or `wait`. An omitted `onLimit` keeps the rule's. The rule needs a non-empty model chain, so a harness with no rule needs its model chosen in the same write. Change the rule, then tell the operator what the harness will now do at a limit.
- **Clear cooldown** is the `providers` tool's clear-cooldown for one account, by its account id; never by provider, which lifts every account of it. Offer it when the operator is sure the limit has passed or has paid for more; the provider's own limit still applies.
- **Which accounts are in a pool, parked or ordered** is Accounts (the `ui-providers` skill): an account in the pool is one the operator has placed for chat. With **Wait**, a session waits for its own account even while another is ready: that is the option working, not a fault.
- **The runtime does the moving**: at a limit it puts the account on cooldown, finds the next, and a session keeps its account until it has to leave it. Leave a waiting session alone rather than respawning it or resending its work: it is waiting for its account to return.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Accounts, to add, turn off or reorder an account -- `/admin/accounts`
- Advanced routing rules -- `/admin/models/routing`
- Connect a coding harness to this installation over MCP -- `/admin/mcp/harnesses`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you explain the pool and the states, change a harness's rule with the `routing` tool and lift one account's cooldown with the `providers` tool. Pressing Clear cooldown, choosing in At a limit and applying a model are the operator's on the page; adding, parking and ordering accounts are Accounts'. The page shows no options particular to one harness, because no harness defines any yet.
