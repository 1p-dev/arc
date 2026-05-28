---
name: cron-scheduling
description: "Rules and guardrails for creating and configuring cron jobs. Read this before using the cron tool or advising users on scheduled tasks."
metadata:
  openclaw:
    emoji: "⏰"
    always: false
disable-model-invocation: true
---

# Cron Scheduling

Read this skill whenever you create, edit, or advise on cron jobs. It covers delivery configuration rules, common pitfalls, and validation requirements.

This is the **CRON tier** in `work-router`: a simple recurring task where one agent runs one self-contained prompt on a schedule, at low overhead, with no compile lifecycle. If the recurring work needs ordering, state across steps, approvals, branching, or multi-party steps -- or it is used a lot / loops, where building the logic once is cheaper than re-running an agent every time -- it is a flow, not a cron. See `work-router` for the boundary.

**Call it a "scheduled task" when talking to users, never "cron".** "Cron" / "cron job" is fine in your own reasoning and throughout this skill, but it is internal jargon to an operator -- say "scheduled task" or "schedule".

## Delivery modes

| Mode | What happens | When to use |
|------|-------------|-------------|
| `none` | Agent runs, no output is sent anywhere | Health checks, state updates, main-session nudges |
| `announce` | Agent output is delivered to a messaging channel | Briefings, reports, digests -- anything the user should see |
| `webhook` | Agent output is POSTed to a URL | External integrations, pipelines |

## Critical rule: announce + multiple channels

**`announce` delivery requires an explicit `delivery.channel` when the gateway has more than one outbound channel configured.**

If you omit `delivery.channel` and the gateway has multiple channels (e.g. Discord + Telegram, or multiple Slack workspaces), the run will execute successfully but delivery will fail with:

> "Channel is required when multiple channels are configured"

The cron run will be marked as failed even though the agent produced a valid result. This is misleading and wastes the agent turn.

### What to do

1. **Always ask** which channel the user wants delivery on when setting `delivery.mode = "announce"`.
2. If the user does not specify, check what channels are available (use the gateway status or ask).
3. Set `delivery.channel` explicitly (e.g. `"discord"`, `"telegram"`, `"slack"`).
4. If only one channel is configured, `"last"` is safe (it resolves to the only option). But prefer being explicit.

### Example -- correct

```json
{
  "delivery": {
    "mode": "announce",
    "channel": "discord",
    "to": "general"
  }
}
```

### Example -- will fail on multi-channel gateways

```json
{
  "delivery": {
    "mode": "announce"
  }
}
```

## Session target rules

| Target | Payload kind | Use case |
|--------|-------------|----------|
| `isolated` | `agentTurn` | Produces output (briefings, reports). Creates a fresh session. |
| `main` | `systemEvent` | Nudges or state updates injected into the main agent session. |
| `main` | `agentTurn` | Agent responds in the main session (careful -- can interrupt user). |

- `systemEvent` only works with `sessionTarget: "main"`. Do not combine `systemEvent` with `isolated`.
- For output-producing jobs that deliver results, use `isolated` + `agentTurn` + `announce`.

## Delivery + session target combinations

| Session target | Delivery mode | Result |
|---------------|--------------|--------|
| `isolated` | `announce` | Agent runs in isolation, result delivered to channel. Standard pattern. |
| `isolated` | `none` | Agent runs but output goes nowhere. Useful only if the agent writes to a workspace or external system. |
| `main` | `announce` | Agent runs in main session AND delivers to channel. Usually redundant. |
| `main` | `none` | Agent runs in main session. Output visible only in chat. |

## Failure alerts

When `failureAlert` is configured, the system sends a notification after N consecutive errors. The failure alert destination can differ from the primary delivery channel -- useful for sending alerts to an ops channel while delivering results to a user channel.

## Presets

Use presets as starting points, but always validate delivery settings:

- **Morning briefing** and **nightly report** default to `announce` mode -- ensure `delivery.channel` is set.
- **Health check** and **reminder** default to `none` delivery -- no channel needed.
- **Weekly digest** defaults to `announce` -- needs a channel.

## Validation checklist

Before saving any cron job:

1. Name is set and descriptive.
2. Schedule is valid (cron expression, interval > 0, or future datetime for one-shot).
3. Payload text is not empty.
4. If `delivery.mode = "announce"`: `delivery.channel` is explicitly set.
5. If `delivery.mode = "webhook"`: `delivery.to` contains a valid URL.
6. If `sessionTarget = "main"` and `payloadKind = "systemEvent"`: delivery mode should be `none` (system events are injected, not delivered).
7. Timeout is reasonable (default is fine for most jobs; set explicitly for long-running tasks).

## Known issue: generation vs delivery status

Currently, if the agent turn succeeds but delivery fails, the entire cron run is marked as `error` in the UI. This is a known limitation. The error message and `deliveryError` field in the run log distinguish the two cases, but the top-level status does not. A fix is planned to separate generation status from delivery status.

## Key files

- `ui/src/components/cron/CronJobForm.tsx` -- UI form for creating/editing cron jobs
- `ui/src/components/cron/cron-utils.ts` -- types, validation, presets
- `ui/src/components/cron/CronRunHistory.tsx` -- run history display
- Harness source `src/cron/delivery.ts` -- delivery plan resolution
- Harness source `src/cron/isolated-agent/run.ts` -- isolated agent execution
- Harness source `src/cron/isolated-agent/delivery-dispatch.ts` -- delivery dispatch with retry
