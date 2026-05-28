---
name: nano-config-safety
description: "STOP gate before any platform config change -- `config.patch`, `config.apply`, `openclaw config set`, gateway setting edits, or any direct write to `~/.openclaw/openclaw.json`. Routes to `config-safety` (which then loads the right `config-<section>` child). A bad config change bricks the platform."
metadata:
  openclaw:
    emoji: "\U0001F6D1"
    always: false
disable-model-invocation: true
---

# Config writes -- STOP. Read this.

**Before you write to `~/.openclaw/openclaw.json` -- ANY write, ANY path -- you MUST `skills_load skill="config-safety"` first, then load the relevant `config-<section>` child skill (e.g. `config-models`, `config-gateway`, `config-agents`).**

This is not negotiable. A wrong write here bricks the gateway. The platform shuts down. Recovery requires shell access to the host -- you cannot fix it from inside Easy. Operators who can't reach an admin lose access until someone manually edits the file on disk and restarts.

If you find yourself about to call `config.patch`, `config.apply`, `openclaw config set`, or write `openclaw.json` directly with `Write`/`Edit`, **stop, load `config-safety`, load the child skill for the section you're touching, dry-run, then write**. Every time. No exceptions.
