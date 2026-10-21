---
name: gws-groupssettings
version: 1.3.0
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

> **Not reachable through the Player One connection.** The installed `gws` (0.22) has no `groupssettings` service in any spelling, so the commands below fail with "Unknown service". Group membership, names, descriptions and aliases are Directory calls and do work through the connection (`gws-admin`). For the settings themselves (who can join, post to and view a group), follow "Admin APIs the connection cannot reach" at the end of `gws-admin`, with the operator's agreement.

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

