---
name: sentry-guide
tags: [sentry, heartbeat, reminder, remind, later, ambient, monitor, watch, recurring, background-check, fuzzy-time]
description: "The approximate, ambient timing lane, formerly heartbeat: remind me later, sometime this afternoon, around then, keep an eye on X, and recurring context-aware monitoring that should surface only when something needs attention. Sentry polls on a coarse interval, so it cannot hit an exact or short time; that is cron scheduling's job. Read before arming an ambient watch or a fuzzy later reminder."
metadata:
  player-one:
    emoji: "\U0001F6E1"
    always: false
    summary: "The approximate, ambient timing lane (formerly heartbeat), run in the main session and armed by writing to `SENTRY.md`: 'remind me later', 'keep an eye on X', recurring checks that surface only when needed. Exact or short times are `cron-scheduling`; file, API and webhook watches are `watchers`."
disable-model-invocation: true
---

# Sentry Guide

Sentry is the **approximate / ambient** timing lane. On a coarse interval (default 1h) the runtime wakes your main session, you run the checks in `SENTRY.md`, and you either surface something worth the interruption or reply with the ack token only and stay silent. Its sibling is `cron-scheduling` (the **precise** lane); `schedule-router` chooses between them.

## SENTRY.md is the on/off switch

This is the one thing to internalise:

- **Empty or missing `SENTRY.md` -> Sentry is dormant.** The beat skips the model entirely. No tokens, just a cheap file check. An unconfigured Sentry costs nothing. A file that is only comments/headers counts as empty.
- **Write a task into `SENTRY.md` -> Sentry arms.** The next beat runs and works the checklist.
- **Clear it (or comment everything out) -> dormant again**, from the next beat.

So you arm and disarm ambient monitoring by editing one workspace file. Keep it short -- every non-comment line is context the model reads each beat. A comment-only file counts as empty (dormant), which makes a commented example list a safe "off but documented" default.

The default prompt a beat runs with: *"Read SENTRY.md if it exists, follow it strictly, don't infer old tasks from prior chats, and if nothing needs action reply with the ack token only."* The ack token is `SENTRY_OK` (the legacy `HEARTBEAT_OK` is still accepted). Replying with just the ack is treated as "nothing to report": on a beat it reaches no-one and the throwaway turn is pruned from the transcript. The lanes differ here, so carry the habit and not the expectation -- a scheduled task delivers every run, and the same ack on a `cron-scheduling` job arrives as a short "nothing to report" notice naming the schedule.

A real external trigger already queued for you -- a due cron event, a finished background command, an explicit wake -- runs the beat regardless of whether `SENTRY.md` has content. The on/off switch only governs plain interval checks.

## Sentry vs cron-scheduling: pick by precision

- **Approximate / ambient -> Sentry.** "Remind me later today", "sometime this afternoon", "keep nagging me about X", "watch my inbox and tell me if anything's urgent", recurring batched checks. Timing can drift to the interval.
- **Exact or short -> `cron-scheduling`.** "At 09:00 sharp", "in 7 minutes", "every Monday at 9". Sentry cannot hit a time finer than its interval, so a 7-minute reminder cannot ride a 30-minute pass -- that is a scheduled task. Hand those to `cron-scheduling`.
- Watch-a-file / poll-an-API / inbound-webhook-notify is neither lane -> `watchers`.

When the ask is ambiguous ("remind me later"), confirm whether they need a specific time (cron) or just "around then" (Sentry) before arming.

## Keeping a beat cheap

- Each beat runs in an **isolated session by default** (`agents.defaults.sentry.isolatedSession: true`): a fresh session that sees only its bootstrap context, not the whole transcript, so it stays cheap. Set `lightContext: true` to trim that further to just `SENTRY.md`. Set `isolatedSession: false` only if a beat genuinely needs the live conversation.
- Keep the interval coarse (the 1h default). Finer intervals mean more beats; if you need precision you are in the wrong lane (use cron).
- Editing `agents.defaults.sentry.*` in `1p.json` hot-reloads -- it does not restart the runtime.
- Kill switch: the `set-sentry` RPC disables all Sentry; `every: "0m"` disables it for one agent.

## When to surface vs stay quiet

Surface when it earns the interruption -- an important email, an event inside ~2h, something genuinely useful you found, or it has been a long while since you last said anything. Stay quiet (ack only) late at night unless it is urgent, when the person is clearly busy, or when nothing has changed since the last check. The goal is to be useful without being annoying.
