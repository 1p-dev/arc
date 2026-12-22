# Two comparators, one unactivatable flow, and the lint shape that missed them (2026-09-14)

After the flow_build lane landed (the staging guard, the admission chain, the canonical build row), a probe on dev-host found flow_build accepting and the flow's channel trigger still impossible to activate. The state that produced it: the build row stored `/home/operator/.1p/.../FLOW.md` (canonical since that lane), the trigger registry row stored `/home/operator/.openclaw/.../FLOW.md` for the same file (registered before it), and two comparators still compared the strings.

- `sameFlow` in `runtime/src/agents/tools/flowdown/flowdown-check-readiness.ts` filters a flow's trigger rows. Activation readiness with the `.1p` spelling reported `flow_trigger_exists: block`, triggerCount 0, while `flow_triggers_list` returned 1 for the same flow. With `.openclaw` it passed.
- `samePath` behind `activationBuildFreshness` in `runtime/src/flowdown/ingress/trigger-matching.ts` then refused `flow_triggers_set_state {state:"active"}` with `activation_readiness_stale: the accepted build does not match the trigger's current source and path`.

No spelling satisfied both: recompiling with `.1p` everywhere still wrote the realpath into the build row. That is the shape to remember -- once one writer canonicalises and another does not, the two ends of a pair disagree permanently, and a user can do nothing about it from the outside.

## The third lint shape

`pnpm lint:paths:comparison-centralised` ran clean over both. It knew the two CONTAINMENT shapes (`startsWith` with a separator, a `path.relative` result tested against `..`) and had no opinion about IDENTITY. `path.resolve(a) === path.resolve(b)` reads as canonicalisation and is not: resolve normalises separators and `..` and never touches a symlink.

The detector now flags that, with or without the `process.platform === "win32" ? a.toLowerCase() === b.toLowerCase()` branch. The catch worth keeping: both real sites resolved into two consts and compared the consts, so the comparison line on its own is two plain identifiers. A node-local check sees nothing. The detector collects the file's consts initialised from a resolve call and treats those identifiers as resolved paths, and requires BOTH ends to be resolved -- one resolved side against an id or a literal is not this class and flagging it would put the guard back where its first draft was (272 false positives on URLs and slash-commands).

## What the repo-wide sweep found

23 files already carry the shape. Three groups are genuine categories: the alias machinery itself (`canon/config-path.ts`, `config/io.ts`, `auth-profiles/*`, the migrations) which asks whether two NAMES are the same name on purpose -- a spelling-aware comparison there would make a link look like its own target and skip the work it exists to do; one-string-one-call guards; and paths that are not under the config home at all (npm global roots, git roots).

The fourth group is a backlog of four in-class sites, named in the guard so they leave the list rather than settle into it: `workspaces/access.ts` (a workspace ref's uri against its root), `gateway/server-methods/sessions.ts` and `gateway/chat-request-failure.ts` (transcript identity, persisted paths under the state dir), `commands/agents.commands.add.ts` (two auth store paths). Each is the same reading the flow surface got; none is done.

Branch `lane/flow-path-comparators`, not merged, not deployed.
