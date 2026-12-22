# A lock/provenance flag's default must be the non-locking value

## The bug
The manual-title guard (auto-title-never-overwrites-user-title) gave
`sessionIndexSetTitle(key, title, source = "user")` a default of `"user"`, so a
`"user"` write set `titleSetByUser = 1` and blocked all later `"auto"` writes.
The reasoning at the time was "every existing rename caller is a manual edit, so
default to user and leave them untouched". That was wrong: the *direct* callers
of `sessionIndexSetTitle` in the plugin are all **automatic** --
`forge.session.activate` seeds "New Agent", `flowEditor.session.activate` seeds
"Edit: <flow>", chat fork copies the parent title. Each fell through to the
`"user"` default, locked its placeholder title, and permanently blocked the
auto-titler. Symptom: a new Agent Forge chat stayed titled "New Agent" forever
even though the auto-title LLM run fired -- its write (and the UI pre-check) were
refused because the placeholder looked user-owned.

The only genuine user path is the `session_index.setTitle` RPC, which already
passes `source` explicitly. So nothing actually relied on the `"user"` default
except the automatic callers that must NOT lock.

## The fix
- Default flipped to `source = "auto"` in `sessionIndexSetTitle`. Only an
  explicit human rename (the RPC's `"user"`) locks a title now; automatic seeds,
  forks, and the auto-titler never lock.
- One-time recovery migration (guarded by a `meta` key) clears
  `titleSetByUser = 0` for rows titled exactly `"New Agent"` or `"Edit: %"`, so
  sessions already stuck on a deployed instance recover on the next boot. Scoped
  to the exact placeholder strings so a real rename is never touched.

## The general lesson
When you add a flag that gates or locks an automatic behaviour, the **default
must be the permissive / non-locking value**. Only an explicit, human-initiated
action should set the lock. Any code path that reaches the write without opting
in must be safe. Defaulting to the locking value means every current and future
automatic caller that forgets to opt out silently disables the automatic path --
a failure that is invisible until someone notices the thing never happened. The
harm is asymmetric: a forgotten "don't lock" is a no-op; a forgotten "this is
automatic" is a permanent block. Default to the side whose forgotten case is
harmless.

Related: auto-title-never-overwrites-user-title, auto-titler-word-count-gate, and [session index](../../../concepts/projects/session-index.md).
