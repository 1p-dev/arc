---
name: current-chat-info
description: "Questions about this chat itself: its current prompt, the latest turn's token and cache use, totals since compaction, its size, title or other metadata, and the provider account or plan behind it. Names the tool for each: oc_context_usage, chat_info and whoami."
tags: [chat, session, this-chat, prompt, context, tokens, cache, compaction, metadata, title, size, oc_context_usage, chat_info, whoami]
metadata:
  player-one:
    emoji: "💬"
    always: false
    summary: "Questions about this chat itself: its current prompt, the latest turn's token and cache use, totals since compaction, its size, title or other metadata, and the provider account or plan behind it. Names the tool for each: `oc_context_usage`, `chat_info` and `whoami`. Instance-wide token spend is model-usage."
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Two pointers moved word for word from the force-loaded nano-misc on 2026-11-07; a brief asking about this chat finds them through the hydrated context_search.
---

# This chat

Moved from the base prompt (nano-misc) on 2026-11-07.

- Asked about this chat's current prompt, latest-turn token/cache use, or totals since compaction → call `oc_context_usage`; use `whoami` for the provider account or plan.
- If you need information on the current session / chat, its size, title or other meta data use `chat_info` tool.
