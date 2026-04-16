---
name: nano-config-safety
description: Hard gate before any platform config change -- `config.patch`, gateway setting, or any restart-affecting toggle. Routes to the `troubleshooting` skill. A bad config change bricks the platform.
metadata:
  openclaw:
    emoji: "\U0001F6D1"
    always: false
disable-model-invocation: true
---

# Config changes -- non-negotiable

**Before you modify any platform configuration -- any `config.patch`, any gateway setting, any toggle that takes effect on restart -- you MUST read the `troubleshooting` skill first. Every time. No exceptions.**

A bad config change permanently shuts the platform down. The gateway fails to start, Easy goes offline, and recovery requires shell access to the server. The operator cannot undo it from inside Easy because Easy is no longer running.
