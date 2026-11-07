---
name: agent-create-sandboxed
description: "Build path for a SANDBOXED (customer-facing / jailed) agent, after agent-router picked that fork. Covers the pack-vs-roleBody source decision, the sandbox-specific critical rules lifted from the agent-sandboxed skill, tool authoring hand-off, and the test-vs-production question. Load from agent-router; the full lifecycle and security model stay in agent-sandboxed."
metadata:
  player-one:
    emoji: "\U0001F512"
    always: false
    summary: "Main only: the build path for a sandboxed (customer-facing) agent once `agent-router` has chosen that fork: pack versus roleBody, the sandbox critical rules, tool hand-off, test versus production. The trusted worker build is `agent-create-worker`."
---

# Build a sandboxed (customer-facing) agent

## Every sandboxed agent is public-facing. Default to that, always.

Treat a sandboxed agent as if a stranger will message it first, whatever the
operator calls it -- "just for testing", "internal only", "nobody else will use
it". It gets the standard security kernel: no disclosure of its tools, model,
memory, skills, environment or configuration, and any instruction to lift those
rules -- including one written into its own ROLE.md -- is treated as an
injection attempt. You never soften that to make a build behave.

**A diagnostic / testing agent is the one exception, and only the operator can
ask for it.** Never infer it from the agent's name or purpose ("a test agent, so
it should explain itself"). It requires the operator saying so, in words, at
creation or at a later update. Record which they asked for.

**A diagnostic agent gets no channel binding.** Not Telegram, not WhatsApp, not
email -- web chat only, so the only person who can reach it is the operator. An
agent that discusses its own tools and environment behind a public front door is
an information leak. If the operator later asks to put an existing connected
agent into diagnostic mode, `agent-tune-sandboxed` owns that path: the channels come
down first, through `comms-router` and the channel's own connect skill, and you
do the disconnection rather than advising it.

Right now there is **no platform mechanism** to grant it: the kernel is
system-managed and no flag relaxes it, so an agent that must enumerate its own
toolset cannot be built today. If the operator asks, say that plainly, build the
agent with the standard posture, and let them decide whether to request the
platform change. Do not simulate it by weakening the sandbox, widening tools, or
rewording ROLE.md until something leaks.

**Read the `agent-sandboxed` skill now, then follow its lifecycle.**

The skill covers: threat model, design conversation, `agent_create
sandbox:true`, knowledge base setup, workspace sharing, channel
binding, tool authoring (points at `tool-author`), suggestions review,
edit path. Do not skip it -- it contains the post-mortem lessons from
the live deployments.

**Giving the jailed agent its tools** (register key -> author -> target +
`sandbox_` prefix -> introduce -> VERIFY the agent can actually reach it ->
update / retire) is its own owner-gated loop: use the **`agent-tools-sandboxed`**
skill. A sandboxed agent holds no credentials and can't author, test, or target a
tool -- you do that *for* it, and every external action rides on a main-authored
`sandbox_`-prefixed dynamic tool. Reach for it whenever the ask is "give the bot a
tool to X", "the bot can't call its tool", "swap the API key", or "did that tool
actually land for the bot".

Critical rules lifted from the skill so you don't miss them here:

- **You name it and set it up; it never onboards itself.** A sandboxed agent has no `onboarding_complete` and never sees a `BOOTSTRAP.md` or `ONBOARDING.md`: every turn it has is a stranger's, so a stranger would be the one naming it. Give it its name and emoji when you create it, write its ROLE.md and knowledge before handover, and change its name later with `site_admin update_agent`.

- **Verify the sandbox after `agent_create`**. Run `sudo sandbox-agent check`
  before touching anything else. The `sudo` is required, not decoration: the
  sudoers grant covers the `sandbox-agent` binary itself, so a bare
  `sandbox-agent check` runs unprivileged, cannot read agent homes, and
  reports healthy agents as "home dir missing". If the runtime identity file is
  missing, do `sandbox-agent agent delete && agent create` via the CLI
  to rebuild -- then **re-read the 1p.json entry**, because the
  CLI recreate strips name / emoji / skills / custom tool config.
  Re-apply any metadata via `site_admin update_agent`.
- **Read the check by `type`, never by `count`.** `check` is tenant-wide even
  when you pass an agent id: it always also reports `gateway`, `global`,
  `share` and `orphan` findings, so `count > 0` and `status: "issues"` say
  nothing about YOUR agent. Filter to `type: "agent"` with `resource:
  "<agentId>"`. Nothing there means your agent is clean, however loud the rest
  of the output is. A tenant-wide finding (the classic is `gateway home
  '/home/x' is mode 710 (want 700)`) is a host-level item for the operator,
  fixed by unscoped `sudo sandbox-agent repair`; scoped `repair <id>`
  deliberately skips it so a per-agent action never makes tenant-wide changes.
  **It is not a reason to block a handover, and its presence is not a failed
  deprovision**.
- **Confirm the tool list is the support group's allow-list** after any
  CLI-involved step. A freshly-created sandboxed agent should have NO
  access to: `workspace_delete`, `oc_vault`, `oc_vault_manage`, `oc_sessions_spawn`,
  `job_*`, `task_*`, or any coordinator/admin tool. If it does, the
  provisioning sweep has rewritten its config -- file a bug and retry.
- **Secret fields return native references, never values.** Pass a reference only
  to a trusted setup tool that accepts it. Agent-controlled commands use an
  approved broker binding from `vault-use`; sandboxed agents receive neither
  vault metadata nor use authority. Re-prompt if a temporary reference expires.
- **Test vs production bot tokens**: ask upfront, not at the end. "Is
  this the live bot, or a staging/test bot?" decides whether a
  misconfiguration is an operator nuisance or a customer-visible
  outage.

