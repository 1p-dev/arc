---
name: nano-config-safety
description: "STOP gate before any platform config change -- `site_admin` action `update_config`/`update_agent`/`batch`, runtime `config.patch`/`config.apply` RPC, or any attempt to write `openclaw.json`. Routes to `config-safety` (which then loads the right `config-<section>` child). A bad config change bricks the platform."
metadata:
  easy:
    emoji: "\U0001F6D1"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The stop-gate before any platform config write. Force-loaded for main + config-touching agents (coordinator, sysadmin); keep it tiny.
---

# Config writes -- STOP. Read this.

**Before you write to `openclaw.json` -- ANY write, ANY path -- you MUST `skills_load skill="config-safety"` first, then load the relevant `config-<section>` child skill (e.g. `config-models`, `config-gateway`, `config-agents`).**

This is not negotiable. A wrong write here bricks the runtime. The platform shuts down. Recovery requires shell access to the host -- you cannot fix it from inside Player One. Operators who can't reach an admin lose access until someone manually edits the file on disk and restarts.

The sanctioned general config writer is `site_admin` (actions `update_config`, `update_agent`, `batch`). Per-agent tool policy is the exception: operators manage it in **Agents > Advanced > Tools**, and `site_admin` rejects `tools` and `tools.*` agent fields. The `write` / `edit` / `apply_patch` tools are blocked on `openclaw.json` since v0.2.29; `config.patch` / `config.apply` RPCs still exist for programmatic callers but require `acknowledged_skills_loaded: true`. The actual file path is shown in the "System paths" block of your prompt -- don't hardcode it (it differs between k8s tenants and bare-metal installs).

If you find yourself about to call any of those surfaces, **stop, load `config-safety`, load the child skill for the section you're touching, then write via `site_admin`**. Every time. No exceptions.

**Deleting is not the same as writing.** `site_admin` cannot remove a direct child of a section (a whole channel, say), and a `null` value never deletes anything -- it is ignored. `config-safety` has the rules: `replace: true` for a key inside a sub-map, runtime `config.patch` for anything else. Load it before you try to remove a key, not after the no-op.
