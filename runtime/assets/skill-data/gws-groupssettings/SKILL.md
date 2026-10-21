---
name: gws-groupssettings
version: 1.1.0
description: "Manage Google Groups settings."
metadata:
  player-one:
    emoji: "👥"
    category: "productivity"
    requires:
      bins: ["gws"]
    cliHelp: "gws groupssettings --help"
tier: deferred
---

# groupssettings (v1)

> **PREREQUISITE:** Read `../gws-shared/SKILL.md` for auth, global flags, and security rules. If missing, run `gws generate-skills` to create it.

> **Optional on Player One.** Groups settings comes only with the optional Workspace admin service at read/write access, and Google answers it only for an account with a Workspace admin role. If the use check refuses a `gws groupssettings` command, do not retry: ask the operator whether they want Workspace admin read/write added and follow the `google-workspace` router's steps for adding it.

```bash
gws groupssettings <resource> <method> [flags]
```

## API Resources

### groups

  - `get` — Gets one resource by id.
  - `patch` — Updates an existing resource. This method supports patch semantics.
  - `update` — Updates an existing resource.

## Discovering Commands

Before calling any API method, inspect it:

```bash
# Browse resources and methods
gws groupssettings --help

# Inspect a method's required params, types, and defaults
gws schema groupssettings.<resource>.<method>
```

Use `gws schema` output to build your `--params` and `--json` flags.

