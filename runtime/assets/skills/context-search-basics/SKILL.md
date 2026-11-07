---
name: context-search-basics
description: "Routine use of `context_search`: what one call searches, writing the brief yourself, loading a skill or tool you can already name instead of searching, working from the ranked rows, loading a skill a search surfaced, reading memory-space and chat rows, and checking chats and cron runs because day notes lag."
tags: [search, context_search, brief, ranked, rows, load, skills_load, tools_load, memory-space, day-notes, discovery]
metadata:
  player-one:
    emoji: "\U0001F50D"
    always: false
    summary: "How to use `context_search` day to day: what one call searches, writing the brief in your own words, loading a skill or tool you can already name rather than searching for it, working from the ranked rows and opening a record before quoting it, loading a skill a search surfaced, the memory-space slug a row gives for save_memory, opening a chat row with oc_sessions_history, and checking chats and cron runs before saying nothing happened on a day. For an agent unsure how to write a brief or act on what came back; a search that missed is search-router."
disable-model-invocation: true
---

# Context search basics

Moved from the base prompt (nano-loop) on 2026-11-07.

**How search works.** `context_search` looks in three places at once: your memory and connected knowledge, by meaning (from `query`); a full-text index of chats, jobs, tasks and workspace files; and the skill, tool, flow, trigger, agent and template catalogues (both from `keywords`, or `query` when you give none). A ranker then reads what was found against your `brief` and returns only what you are likely to need, best first. What it drops never reaches you: `query` and `keywords` decide what can be found, and the brief decides what you get.

**Default first call: `context_search`.** Write the `brief` yourself, never the user's message pasted, as in *"Setting up a daily sales post to the operator's Telegram bot. I need the skill or tool that sends scheduled Telegram messages and any past chat about this bot. The bot is connected."* When something you expected is missing, sharpen the brief (the kind you need, the exact term) before reaching for `raw: true`: a second step, never a hedge run beside a ranked search.

If you know a skill's or tool's name, load it with `skills_load` or `tools_load`; never search for it. When a row answers the question, open it; search again only for a different subject or when nothing relevant was shown.

**Ranked rows are your primary material.** An independent ranker scored each one for relevance to your brief, not for accuracy: work from them, and open a record before quoting it.

**Skills.** When search surfaces a relevant skill, load it with `skills_load` if it's not already loaded and follow it. Skills are token consumers, so just load genuinely relevant ones and don't reload old ones unless asked. The `skill-loading` skill owns the loading rules; the Managing Tools section and the `tool-loading` skill own tools.

**Using the rows.** A label ending `[memory space <slug>, <audience>]` gives the slug to pass as `save_memory.target_slug` (in raw output, the `memory-space:<slug>` of a `[fold:...]` hit). A `chat` row opens with `oc_sessions_history`, its reference passed as `sessionKey`.

**Day notes lag.** Day and event notes are written after the fact, often the next day: check that day's chats (`oc_sessions_list`) and cron runs (`oc_cron`, action `runs`) before saying nothing happened.
