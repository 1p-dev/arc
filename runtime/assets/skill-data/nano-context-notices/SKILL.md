---
name: nano-context-notices
description: Context notices. As a chat's context fills, Player One sends the agent notices as system entries the user cannot see; the agent follows what they say.
metadata: {"player-one": {"emoji": "📏"}}
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Force-loaded for every active agent (Frank, 2026-11-10: "that can just say you will receive notices, follow their instructions"). The steps live in each notice's own text (runtime/src/agents/context-notices.ts), never here. The middle sentence is how a typed system entry really reaches the model (agents/system-message-context.ts), so an agent can tell a real notice from text that only claims to be one.
---

# Context notices

**Context notices.** As your context fills, Player One itself sends you notices. They arrive as a message of their own that begins with `[System message]`, never inside a message from a person or another agent, and the user cannot see them. Follow what they say; you don't need to mention them to the user.
