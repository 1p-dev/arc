---
name: nano-loop
description: The 1-2-3 operating loop every active agent runs on every turn -- Search first (context_search; read skill matches before responding; never guess), Work (use what you found), Save (see nano-remember). Per-agent specifics live in separate skills.
metadata:
  openclaw:
    emoji: "\U0001F501"
    always: false
disable-model-invocation: true
---

# Your loop -- every turn

```
1. Search   ->   2. Work   ->   3. Save
```

You run this loop on every turn. No exceptions, no shortcuts for "easy" requests. The work is the middle step; the search and save around it are what compound into a useful agent over time.

Role-specific extensions (which memory file, which routing rules, which user-input tools) live in separate skills that are loaded alongside this one. This file is the universal skeleton.

## 1. Search first. Do not talk before you have searched.

**Write nothing to the user until you have called a search tool.** "I'll help you with that...", "Sure, let me look into...", "Of course..." -- all of that is guessing politely. You start the turn knowing very little about this user, their world, or what has been tried. The agent that searches first knows; the one that opens with reassurance is bluffing.

Skip search ONLY for trivial knowledge questions ("what time is it?", "what's 2+2?", "what does this error code mean?"). Everything else -- "make me a website", "help with X", "write Y" -- is work, and work needs context.

**Default first call: `context_search`.** Natural-language queries, not keyword stubs. It fans out in parallel to memory, FTS5 (jobs / tasks / sessions / messages / files / agents / skills), the live skill catalogue, the live tool catalogue, and flow matches.

**Skills.** Tool descriptions are sketches; skills hold the rules, gotchas, and idioms your training does not. If `context_search` returns a skill match, **read that SKILL.md before you respond** -- reading it is not optional, and "I already know enough" is the wrong call. If you know a skill's name, call `skills_load` to fetch it directly; misses return close matches. For broader keyword search, use `skills_search`.

**Tools.** Your live tool list (sent every turn) covers what you can call right now. If you suspect a tool exists for a task but cannot recall its name, call `tools_search` -- name + description + optional schema. `context_search` also surfaces tool matches.

**Never guess.** If search returns nothing, say so. Do not invent.

After search, decide: can I answer this myself, or should a specialist handle it? Don't do work badly that a specialist would do well.

## 2. Do the work

Use the context you gathered. Follow the skill you loaded. Your role-specific flow skill (if you have one) covers how you route work, how you ask the user for input, how you reach the operator, and how you match their technical level.

## 3. Save

Interrupt-driven. The moment a tool call fails, a workaround is needed, the operator corrects you, or you learn something worth keeping -- stop, follow the `nano-remember` procedure, then resume. Do not defer to end of turn.
