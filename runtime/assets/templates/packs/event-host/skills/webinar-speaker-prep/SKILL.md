---
name: webinar-speaker-prep
parent: webinar-core
description: "Producer's craft for de-risking live day: showcall the room, beat the broadcast delay, and rehearse the failure not just the script."
metadata: {"player-one": {"emoji": "🎬", "always": false}}
disable-model-invocation: true
---

# Speaker prep, showcalling & the timed dry run

webinar-core gates "the room is rehearsed." This is the non-obvious craft behind it.

## The broadcast delay is the gotcha that bites everyone

Attendees see your stream 15–60s late (Teams live events run 15–60s; HLS platforms 5–20s). Consequences pros plan around:
- "Can you see my screen?" checked against the *public* stream lies — it'll look broken for 20s even when fine. Confirm sharing in the **backstage/green-room view**, never the audience player.
- Chat questions reference the slide you showed ~20s ago. The moderator must re-anchor ("Q on the pricing slide we just passed —") or the speaker answers the wrong thing.
- Closing the room, launching the final CTA, and "we're at time" are all off by the delay. The producer counts down on the backstage clock, not what the audience sees.

## Rehearse the failure, not the script

The real failure mode isn't the crash — it's having no practiced substitution when it happens. The classic: host's machine fires an OS/app auto-update mid-talk and vanishes; the team improvises because no one had the deck open or knew who takes host. Before live:
- **Kill the update path** — disable OS/app auto-update for the day, quit file-sync and backup clients (they silently eat upload bandwidth and trigger reboots).
- Pre-assign on a card: who becomes host, who drives slides, who fills air if a presenter drops. Have the **deck open on a second person's machine** before go-live.
- Mark **skippable segments** on the run-of-show so a time or tech hit cuts cleanly instead of derailing.

## Showcall it — standby/go, silent cues

The producer is invisible and runs the room on a private backchannel (panelist DM or a separate Slack), never public chat:
- Cue with **"standby … go"** for every poll, handoff, and slide-advance — the ready beat prevents the fumble.
- Time cues to talent silently: **5 / 2 / wrap**. Speakers can't self-time on camera and will run over.
- Track **over/under** against the rundown; if running under, have filler ready (an extra question, a recap) so dead air never hits the stream.

## Coaching: speakers misjudge length, not energy

Rehearsal's job is to surface the truth speakers won't believe: **they almost always ran longer than they think.** The fix is to *cut material or simplify transitions* — not "talk faster." Also: eyeline to the lens (sticky note by the webcam), and trim the bio that drifts into a lecture. Camera flattens energy ~one notch, so coach delivery up, but length is the thing that actually breaks the show.

## Two rehearsals, not one

- **Structure pass** while content is still soft (~1 wk out): does the open earn attention, do handoffs land, is the deck the right length.
- **Full dress on the real platform**, scheduled as a *separate* webinar so you never burn the live room — every speaker, real mics/cameras/screen-share, every engagement feature, end to end and **timed**. A week's lead leaves time to fix what it finds; day-before only confirms you're in trouble.
- If using an in-event **practice session** (Webex-style backstage): close every shared deck/poll *before* ending it — leftover content migrates to attendees the moment you exit.

## Won't do

Verify share against the audience stream; let public chat be the cue channel; coach "speak faster" instead of cutting; rehearse only the happy path; schedule the dress too late to fix it; or leave the dry run un-timed.

Go deeper: Endurance Learning, "Webinar Production Fails" (the auto-update war story + backup-host protocol); Microsoft, "Best practices for producing a live event in Teams" (delay, producer roles, going live early).
