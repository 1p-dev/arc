---
name: shakedown-comms
parent: shakedown
description: Deep-dive shakedown probes for channels, webhooks, cron schedules and the operator surfaces; flows have their own deep dive in `shakedown-flows`. Load when the shakedown's Channels or Automation lane came back red or unclear, or when recent change landed in messaging, triggers or scheduling.
metadata:
  player-one:
    emoji: "📡"
    always: false
disable-model-invocation: true
---

# Shakedown: channels, automation and operator surfaces

Everything here delivers to somebody, which makes the blast radius the first consideration rather than an afterthought.

**Send only to the operator's own handle**, or to a test destination they name in that same message. Never a contact list, never a group, never an outbound email to a real correspondent, never a broadcast. A channel probe proves the send path resolves and delivers; it does not need a stranger to receive anything.

Use the probe brief and verdict contract from `shakedown`. Each channel is its own eligibility test: not configured means `skip`, with the reason.

## Channels

| # | Probe | Observe |
|---|---|---|
| C.1 | Webchat: a turn through the web session | delivered and rendered |
| C.2 | Telegram: send to the operator's own chat, then reply from it | both directions land |
| C.3 | Telegram: disable the account, re-enable it, send again | the update offset is kept, so no backlog is replayed or lost |
| C.4 | WhatsApp: send to the operator's own number | delivered; group policy is not silently dropping it |
| C.5 | Email: send to the operator's own address, then reply to that mail | the **correspondent** is reported as the trigger conversation, not our own mailbox |
| C.6 | Matrix, Discord or Slack where configured | delivered; auth resolves without racing the token |
| C.7 | A configured-but-disabled channel | reported as unavailable to the agent, with the reason, rather than failing silently |
| C.8 | `channel_pairing` state for every configured channel | accurate, and matching what `connections` says |

C.5 is the one that has actually broken: an inbound reply attributed to our own mailbox routes the conversation to the wrong place, so the operator sees a thread talking to itself.

## Webhooks

| # | Probe | Observe |
|---|---|---|
| W.1 | `oc_webhook` register a hook with the run tag | returns a public URL on the `/webhooks` prefix that tenant ingress actually routes |
| W.2 | Call that URL from outside | the hook fires and the agent receives the payload |
| W.3 | Wrong secret, then wrong method | each rejected with a clear status |
| W.4 | Inbound hooks switched off in config | the tool reports **unavailable to the agent**, not only in the UI |
| W.5 | Delete at cleanup | the URL stops resolving |

W.1 is a prefix question, not a routing-code question. A hook that works on the runtime directly and 404s publicly means the prefix and the ingress disagree.

## Cron

| # | Probe | Observe |
|---|---|---|
| S.1 | `oc_cron` add a job with the run tag, a minute out | listed with its next fire time |
| S.2 | Let it fire, then read its runs | a run recorded with its outcome |
| S.3 | A **quiet** run (nothing to report) that the operator asked to be reported | the report is still delivered, and the notice **names the schedule** |
| S.4 | A quiet run whose delivery is suppressed | recorded as a miss, rather than as a success |
| S.5 | Run-now | executes immediately, separately from the schedule |
| S.6 | Edit the cadence, re-list | the new cadence returned |
| S.7 | Delete at cleanup | gone from the list and from the scheduler |

S.3 and S.4 are the same invariant from both sides: silence is a result, and an operator who asked for a report gets one either way.

## Flows

Flows have their own deep dive: load `shakedown-flows`. It carries the end-to-end flow that Step 0 starts and lane 9 reads, and the probes for authoring, lint, compile, running, triggers, approvals, healing and history.

## Operator surfaces

| # | Probe | Observe |
|---|---|---|
| O.1 | `operator_notify` | lands in the operator's inbox |
| O.2 | `operator_ask` | blocks until answered, then returns the answer |
| O.3 | `operator_open_chat` | the one-click nudge opens the right chat, in the right project |
| O.4 | `ui_show` (a `confirm` card) | reaches the operator and the answer returns |
| O.5 | `bug-report` composed from text the operator wrote | filed **verbatim**, not rewritten into the template |
| O.6 | `whoami` and `chat_info` | identity, role, project and session key all correct |

## Checks for the 2026-09-24 fixes

The voice rows skip without a voice provider.

| # | Probe | Observe |
|---|---|---|
| 0924.1 | `tools_search` for `audio_say`; `voice` `voices` (with `voiceId`) and `account`; `skills_search("voiceover narration")` (#802) | `audio_say`'s `model` gives the default as the agent's stored `ttsModel`, else `eleven_flash_v2_5`, and `"narration"` as `narrationModel`, else `eleven_v4`, with no Turbo; `get_voice` lists verified languages per model and the stored settings; `get_account` gives plan and usage, or `missing_permission` naming `user_read`; `voiceover` ranks first and loads |
| 0924.2 | `audio_say` one sentence with `model: "narration"` and a `stability`. It renders a clip, so only with the operator's agreement to the spend (#802) | the result names the narration model and echoes `voiceSettings`; where `get_account` shows no quota left, it answers `out_of_credits` or `plan_limit` in plain words, not `tts_failed` |
| 0924.3 | `operator_notes` `read`, then `set_language` with `"English"` (#752) | `read` names the card's language or none; the set is refused `invalid_language` suggesting `en`, and the card is unchanged |

## Reading a red result

- **Delivered but never received** is nearly always the destination, not the channel. Confirm the handle resolves before calling the channel broken.
- **A hook that works locally and 404s publicly** is W.1: the prefix, not the handler.
- **A cron job that fires but says nothing** is S.3 or S.4, and the two are distinguished only by the run record. Read it before deciding.
- For a live fault rather than a test finding, `flow-router` owns trigger and provider diagnosis, and `trigger-debugging` owns a trigger that will not fire.
