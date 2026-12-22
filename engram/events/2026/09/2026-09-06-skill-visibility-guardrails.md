# Project skill visibility: guardrails on hint and force

Date: 2026-09-06
Branch: `lane/skill-visibility-guardrails`
Commits: `3ba332192`, `3864c97f6`, `4de7624fa`

## What prompted it

`project_skills_admin` started honouring the `visibility` argument on create and
update (`e02630ab2`). That closed a real trap, and opened another: an agent that
could not set a mark before will now set one often, and nothing in the schema
said what a mark costs.

The operator's ruling, verbatim: "can we make tool descriptions ask to use these
features with care - the hinting is for genuinely only important skills, and
force should be confirmed with operator (uses tokens on every further agent
call)".

## The cost model these guardrails use

From an internal plan, the three-tier table, which
is the authority for skills (the `tiered-tools-visibility` decision record is
about TOOL schemas and carries no per-skill figures):

| Tier | What the agent sees | Cost |
|---|---|---|
| force | full SKILL.md in the system prompt | ~200-2000 tokens each, every turn |
| hint | name + one-line description | ~15-30 tokens each, every turn |
| search | nothing until `skills_search` | zero |

The same file caps an agent's hint list at ten, repeated in code at
`runtime/src/agents/prompt-config/config.ts:180`. That is where the project
ceiling of ten comes from; it is not a number someone picked.

## What shipped

1. The tool description asks for a searchable default, and the `visibility`
   argument description prices every mark. The skill text that teaches the tool
   (`runtime/assets/skills/projects/SKILL.md`, the marketplace install step)
   says the same in one line. `platform-tests/unit/agent-tools-surface.json`
   moved with the description, one row, deliberately.
2. `force` through the tool is refused on create, update and set_visibility,
   quoting the per-turn cost and naming the route: ask with `operator_ask`, then
   the operator sets Always loaded in project settings. No argument grants it -
   a flag the caller sets is the caller's word, not the operator's confirmation.
3. A further `hint` is refused once a project holds ten, naming the count, the
   skills holding the space and the remedy. Re-marking an already-hinted skill
   is not refused: it adds nothing to the prompt.

All three guards live in the tool, never the store. Three callers share the
store mutators - the RPC handlers in `runtime/src/agents/skills/rpc.ts` (the
operator's dashboard path), the backup restore in
`runtime/src/backup/apply-skills.ts`, and this tool - and only the tool is the
agent's door. Cases pin the other half: the store still promotes to force and
still hints an eleventh, so a later attempt to "tidy" the guard into the store
fails loudly.

## Follow-up: there is no generic operator approval a tool can raise

The right shape for force is an approval request the operator answers in the UI,
as with a command approval. That primitive does not exist in a general form:

- `exec.approval.{request,waitDecision,resolve,list}` is the only approval
  registry with a decision surface, and it is exec-shaped throughout. Its
  request schema demands `command`/`commandArgv`, `cwd`, `host`, `security` and
  `ask`; the operator inbox renders it under "Command approvals" with the
  command text.
- Vault approvals are vault-item shaped, tied to grants and requests.
- `operator_ask` blocks and returns the operator's prose. Prose is not a
  decision: a tool cannot read approval out of it without guessing.

So a tool that needs the operator's yes has nowhere to ask. Today each such tool
either invents its own path or, as here, refuses and hands the agent a manual
route. A generic `approval.request {title, detail, cost, decision}` with an
inbox card, reusing the exec approval manager's two-phase registration and
`waitDecision`, would let any tool gate a costly or irreversible action on the
operator's answer. Worth designing before the next tool needs it.

## Known edge

The hint count is read outside the store's mutation lock, so two concurrent
hints could both see nine. It is a budget guardrail, not a security boundary,
and the operator's own path is deliberately unlimited, so the honest fix if it
ever matters is to move the count inside the store behind an explicit
caller-is-an-agent flag rather than to lock in the tool.
