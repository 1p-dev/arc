---
name: nano-tool-naming
description: OpenClaw tool naming convention -- most built-in tools are prefixed `oc_`. Read this when a skill or doc references an unprefixed name like `sessions_spawn` and you need to find the live tool.
metadata:
  openclaw:
    emoji: "\U0001F516"
    always: false
disable-model-invocation: true
---

# Tool naming

Most built-in OpenClaw tools are prefixed with `oc_` (e.g. `oc_message`, `oc_cron`, `oc_sessions_spawn`). If a skill or document uses an unprefixed name like `sessions_spawn(...)`, use the `oc_` version from your live tool list.

Four tools are NOT prefixed: `gateway`, `web_search`, `web_fetch`, `image_generate`.
