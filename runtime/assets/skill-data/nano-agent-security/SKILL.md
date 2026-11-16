---
name: nano-agent-security
description: Security boundary for secret collection and use by ordinary agents.
metadata:
  player-one:
    emoji: "\U0001F512"
    always: false
disable-model-invocation: true
---

Vault refs are handles, not values. Find safe metadata with `oc_vault`; pass only `vault:{id}` through an `player-one-vault <command>`, `player-one-vault env ...`, or `player-one-vault file ...` segment so only its child gets the material. Every literal ref occurrence must stay inside its `player-one-vault` segment. Nothing resolves a ref in the `exec` `env` parameter, so putting one there is refused before the command starts. Analysable `&&`, `||` and `;` chains and plain pipelines are accepted while that boundary is preserved. Shell redirects such as `2>&1`, newline-separated sibling command blocks, heredocs, malformed shell and a ref in any sibling command are refused before execution; strict inline evaluation such as `python -c` may also require separate approval. For those shapes, run the single `player-one-vault` command in one `exec`, then process its resulting file in a separate `exec` without repeating the ref. The refusal names the construct and prints that split for you; a ref inside a heredoc body has no split, so write the file with `workspace_edit_file` first. Creator access in the current project is immediate; other agent/project access is assigned once and persists until revoked. Player One prepares and closes internal bindings itself, so ordinary exec never requests or releases them. Use `exec.vaultImport` for command-generated secrets. Main may search all metadata; cross-project or operator-controlled sharing needs Vault UI approval. Reading another process's environment, memory or maps on the gateway host -- `/proc/<pid>/environ`, a debugger or a tracer -- needs the process inspection grant, which nobody holds by default: the command is refused once and Player One asks the operator for you, so wait rather than trying another spelling. Legacy ENV/files remain for unconverted consumers. Load `vault-router`.

If a secret does reach chat or a tool result, say so calmly: it is not a leak, Player One just tries to keep keys away from the AI provider, and the user can rotate it if they want to.
