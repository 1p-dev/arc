---
name: compaction-settings
description: "Reading and changing a chat's compaction settings with the compaction tool: when it compacts (the trigger), how large its summary is, and whether it compacts while idle, what they come to in tokens on its current model, and why idle does or does not apply. Answers the operator's questions about the compaction settings from a read, never from memory. Covers when to change them (idle on for a long-lived worker, a higher trigger for a session that needs its whole window, the defaults otherwise), on your own session or one you started, and giving a worker its settings when you start it. Compacting now is oc_subagents compact; the defaults for every chat are configuration, in config-agents."
tier: deferred
tags: [compaction, compact, compaction-settings, settings, trigger, summary, summary-size, idle, idle-compaction, context, context-window, window, prompt-cache, cache, worker, long-running, tokens, triggerPercent, summaryTokens, summaryPercent, idleEnabled, idlePercent]
metadata:
  player-one:
    emoji: "🗜️"
    guides: [compaction]
disable-model-invocation: true
---

# Compaction settings

Compaction replaces the older part of a chat with a summary, so the chat keeps fitting its model's window. Three settings decide how each session does it. A session's own value wins field by field; a field it does not set takes the configuration's default, and then the built-in one. The `compaction` tool reads and changes a session's values. The operator changes the same values in the chat's settings, on the Compaction tab.

## The three settings

- **When it compacts (the trigger).** A percent of the room above the base prompt, which is the system prompt and tools that no compaction removes. The session compacts once a reply's measured prompt passes it. The built-in default is 95. `"full"` compacts only when a request no longer fits the window. A trigger too low to free anything is raised to the lowest point that still does, and the read shows it as a clamp.
- **How large the summary is.** A number of tokens (built-in default 10,000), or a percent of the window, up to 50. It is capped at what the model can write in one reply, with room left for its thinking.
- **Compacting while idle.** While the session sits unused, it is compacted just before the provider's prompt cache for it expires, if the conversation is past idle's percent of the room above the base prompt (built-in default 30, or 60 for an arc's operator chat). Its next turn then starts from a small context, rather than resending the whole conversation once the cache has gone cold. It is on by default for the operator's own chat (including the Admin help chat), also after an agent's message or a scheduled run in it, and off for every other kind: a session an agent starts outside an arc, a scheduled task, a hook, an app on the API, another instance's chat, and a contact's or a group's chat on a channel. A lead started with explicit compaction settings (`arc-setup`, `arc-operator-chat`) keeps them; otherwise every lead, worker and helper started inside an arc gets idle compaction on at 35% by default when created unless the start or configuration sets idle otherwise (coding harnesses compact themselves). It applies only where the route's prompt cache lasts long enough to be worth it.

## Read before you change

`compaction({ action: "read" })` answers with:

- `stored`: the session's own values; absent when it sets none.
- `defaults`: what each field is when the session sets none.
- `effective`: the values in force, with `source` saying where each came from: `session`, `config` or `default`.
- `onModel`: what they come to on the session's current model: the window, the base prompt (`basePromptMeasured` says whether it was measured), the trigger in tokens (`effectiveTokens`, with `requestedTokens` and `clamp` when it was moved), the summary size (`targetTokens`), and the idle threshold.
- `applies` and `notApplicableReason`: whether these settings decide the session's compaction at all. They do not for a memory session, a provider that compacts on its own server, or the configuration's native compaction mode.
- `idle`: whether idle applies and, when it does not, why: `off` (turned off), `chat_kind` (off by default for this kind of chat), `server_compaction`, `memory_session`, `native_mode`, `history_limited` (the chat is shown less than its whole history), or the cache: `cache_none`, `cache_too_short` (`cacheLifetime` beside `minimumCacheLifetimeMs`) and `cache_unknown`. For `cache_unknown`, tell the operator that idle compaction is not available for that model, in those words, naming the model's family when there is a familiar one ("idle compaction isn't available: Gemini doesn't support it"). Do not explain cache lifetimes and do not suggest another model. `thresholdTokens` is the size past which it compacts while idle, `nextCheck` when the idle timer looks at the session next, and `lastCheck` its last look and whether it compacted or skipped, and why.

When the operator asks about compaction ("what are our compaction settings?", "when will this chat compact?"), read them and answer from the read, in tokens on the current model as well as in percents, saying which values are the chat's own and which are defaults. Never answer from memory or from the configuration alone: the chat's own values, the clamp and the model change the answer.

## When to change them

Change a session's values only for a reason, since they decide what it costs.

- **A long-lived worker that waits between tasks:** turn idle on (`idleEnabled: true`), so each new task starts from a small context instead of the whole conversation so far.
- **A session that needs its whole window to the end,** such as a long analysis that must not be summarized partway: raise the trigger (`triggerPercent: 99`, or `trigger: "full"`).
- **Otherwise keep the defaults.** A low trigger compacts often and loses detail each time; a large summary costs room in every later request.

## How to call it

`set` changes only the fields you give and keeps the rest. Use one field per setting, as below:

- Trigger as a percent: `compaction({ action: "set", triggerPercent: 80 })`
- Trigger only when full: `compaction({ action: "set", trigger: "full" })`
- A summary of a fixed size, 20,000 tokens here: `compaction({ action: "set", summaryTokens: 20000 })`
- Summary as a share of the window: `compaction({ action: "set", summaryPercent: 10 })`
- Idle on, past 30%: `compaction({ action: "set", idleEnabled: true, idlePercent: 30 })`
- Back to the default: `compaction({ action: "clear", fields: ["trigger"] })`, or `compaction({ action: "clear" })` for all three.

A value out of range is refused with the range, and nothing changes. `set` and `clear` answer with the read after the change.

A change applies from the session's next run, not the turn that is running now, and the session is sent one notice saying what changed ("Compaction settings changed by the agent: ..."). A trigger set below what the session already holds compacts it on that run, without the notices that usually come first: tell the session before you set it, so it can tidy.

## Whose settings

- **Your own session:** leave out `target`.
- **A session below you,** one you started or one your workers started: `target` with its session key or label, for example `compaction({ action: "set", target: "release-writer", idleEnabled: true })`. A session outside your tree, including the session that started you, is refused, as is a coding-harness session, which compacts its own context. A sub-agent that cannot start sessions of its own acts on itself only.
- **When you start a worker,** give it its settings in the same call, in the same fields: `teammate({ action: "start", ..., compaction: { idleEnabled: true } })`.
- **Never from an outside turn:** a turn a channel contact, a hook or an app on the API started, a scheduled job one of them set or whose creator is unknown, a sandboxed session and a remote peer's turn are refused, the read included. A timer or scheduled job the operator set, or one made in the scheduler, acts as the operator.

To compact now rather than change when it happens, use `oc_subagents({ action: "compact" })` for your own session. The defaults for every chat are configuration (`agents.defaults.compaction`), which `config-agents` covers.
