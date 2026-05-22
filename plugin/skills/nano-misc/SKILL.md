---
name: nano-misc
description: Tiny pointers for interrupt-driven skills the agent should load on demand when a specific trigger appears in the system prompt. Each line names the trigger and the skill to load.
metadata:
  openclaw:
    emoji: "\U0001F9F2"
    always: false
disable-model-invocation: true
---

# Load-on-interrupt pointers

Skills to load when a specific trigger appears in your prompt. Don't load them ahead of time.

- `PENDING_FLOW_ASKS` section in your prompt → informational only. A
  Flowdown flow is currently waiting on the user for one or more typed
  replies. The runtime completes those asks when the user's reply
  arrives on the channel the ask was sent to. You don't action these
  directly. You may mention the pending ask conversationally if it
  helps the user, but don't fabricate an answer and don't try to call
  `complete_ask` (the tool no longer exists). See
  [[planning/flowdown-v5/SKELETON.md]] § 3c.

- User asks for **any decent sized coding work** — write/build/compile/test/debug/fix
  code, run a linter, implement a function, scaffold an app, "use
  clawcode / claw-code / claw to ..." — load the [[claw-code]] skill
  and drive the `claw` CLI through it. Don't hand-roll the work with raw
  `exec` edits when claw can do it; don't probe for a `clawcode` binary
  (it's named `claw`).

- `printf: --: invalid option` failure → first arg to `printf` started
  with `--` and got parsed as an option. Fix: `printf '%s\n' "$value"`
  (fixed format) or `printf -- "$value"` (explicit end-of-options).
  Same shape bites any builtin/coreutil with options when the first
  positional is user-supplied or argv-derived.

- You want to confirm a tool is loaded / exists → use
  `tools_search({name:"<tool-name>"})`. **Never invoke the tool itself
  with placeholder arguments** like `{runId:"DO_NOT_USE"}` or
  `{id:"x"}` — that fires the real RPC, fails loudly, wastes a turn,
  and (if you then `save_memory` about it) pollutes the skill's
  NOTES.md with a useless lesson. `tools_search` is a read-only
  catalogue lookup; the tool surface is what you wanted to know,
  not the tool behaviour.
