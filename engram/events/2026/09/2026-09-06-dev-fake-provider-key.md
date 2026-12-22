# The dev-fake inline key was never dead, and agent.wait was hiding what was

Lane `fix-dev-fake-provider-key`, coordinator {2f8}, 2026-09-06, from
`origin/main` 1885e5756. Written to correct a finding and to record the defect
that made the finding possible.

## The finding that was handed over

The battery-concurrency lane reported that a freshly booted gateway could not
serve a turn on `player-one-dev-fake`: every turn died at
`No API key found for provider "player-one-dev-fake"` while `agent.wait` settled ok.
Its diagnosis, from an off-gateway reproduction, was that the turn path calls
`resolveApiKeyForProvider` without a `cfg`, so the inline
`models.providers.player-one-dev-fake.apiKey` is dead surface on a fresh install.

## What the turn path actually does

It passes its config. `runtime/src/agents/pi-embedded-runner/run.ts` calls

    getApiKeyForModel({ model: runtimeModel, cfg: params.config, profileId: candidate, store: authStore, agentDir })

and `getApiKeyForModel` forwards `cfg` straight into `resolveApiKeyForProvider`
(`runtime/src/agents/model-auth.ts`). Every runtime caller passes one. No
caller drops it.

Proved end to end rather than by reading:
`runtime/src/gateway/dev-fake-turn.e2e.test.ts` boots a real gateway whose only
dev-fake credential is the catalogue's own inline literal (no auth profile, no
environment variable, `PLAYER_ONE_DEV_FAKE_PROVIDER` unset), sends one real
`chat.send`, and reads the fake provider's request body off the wire: the
provider was asked for `echo-128k` and the reply is that request's last user
message echoed back. The inline key is honoured and there is no dead surface to
remove. `runtime/src/dev-fake/catalog.ts` already said so: `DEV_FAKE_API_KEY`
is a literal because the model resolver wants a Bearer token to attach, and it
must be a literal because a missing-env SecretRef crashes the runtime at boot.

**The precondition is that the entry is in the config the gateway BOOTS with.**

## What a genuinely fresh install does (open, not fixed here)

With `PLAYER_ONE_DEV_FAKE_PROVIDER=1` and a config carrying nothing of the fixture,
measured in process on 2026-09-06:

- A turn immediately after boot is refused `unknown agent id "dev-fake-128k"`.
  The reconcile is fire-and-forget (`gateway/player-one-boot.ts`, `void (async () =>
  ...)`), so the provider entry and the eight `dev-fake-*` agents appear about
  a second later.
- After they appear, a turn on a dev-fake agent answers
  "Claude credentials rejected", not the fixture's echo: the router pins go
  through `withLoopbackGateway` on the CONFIGURED gateway port, which an
  in-process gateway is not on, and `agents.list[].model` is the field the
  2026-07-17 Model Router migration retires.

So an in-process suite that wants the dev-fake fixture must put
`buildProviderEntry()` in the config it boots with and pin the model there;
`PLAYER_ONE_DEV_FAKE_PROVIDER=1` alone does not give a usable fixture inside one
process. Whether the boot should await the reconcile is a decision for the
coordinator, not this lane.

## The defect that hid all of it

Every one of those failures settled `agent.wait` as `ok`.

`chat.send`'s dispatch promise RESOLVES on a failed turn. The runner converts a
terminal failure into a final assistant card ("⚠️ Agent failed before reply:
...", or the provider-issue card) and returns `kind: "final"`
(`auto-reply/reply/agent-runner-execution.ts`). Its `.then()` then wrote the
run's terminal gateway-dedupe entry unconditionally as `ok: true,
status: "ok"`, and `agent.wait` returns that cached entry before it looks at
anything else. The lifecycle `phase: "error"` the runner did emit was not
consulted, and could not have been in time anyway: `server-methods/agent-job.ts`
parks a terminal error for a 15-second retry grace so a following `start` can
cancel a premature one.

Two sources of truth for one outcome, and the one that never learned about the
failure won.

Fixed by making the completion read the same authority: `chat.send` starts
lifecycle tracking before dispatch and, on completion, writes `status: "error"`
when the run's observed terminal outcome is an error. Reading the parked
snapshot is sound at that moment precisely because the run has finished, so the
grace's question ("is another `start` coming?") is already answered.

Boundary change, flagged: a duplicate `chat.send` under the idempotency key of
a failed run now replays the failure rather than `ok`. That matches what a run
whose dispatch REJECTED already did.

## The lesson worth keeping

A turn that fails before the model settles exactly like one that ran. Any suite
that drives turns needs an assertion on the wire (the provider's own request
count or body), not on the settle status alone. The battery-concurrency lane
learned this the expensive way and added a `modelCalls` guard; that guard is
the reason the fixture problem was seen at all.
