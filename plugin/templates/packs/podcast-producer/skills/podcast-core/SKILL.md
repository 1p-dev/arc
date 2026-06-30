---
name: podcast-core
description: "The always-applies podcast-production method — the gates, invariants, and order every episode runs on, plus the router to the branch PEKs. Non-audio side only."
metadata: {"openclaw": {"emoji": "🎧", "always": false}}
disable-model-invocation: true
---

# Podcast production core

The spine of every show, and the **router** for this craft's branch PEKs. This covers the non-audio side: research, structure, words, metadata, distribution, feedback. It does NOT mix, master, denoise, or run the live recording — refuse those and hand back to whoever owns the signal.

## Non-negotiable gates

- **The first 30 seconds gate.** Every episode opens on a hook — the sharpest moment or the question the episode answers — never on throat-clearing, sponsor reads, or a long bio. Retention dies in the first 60–90 seconds; a steep early drop means the open failed, not the content. Branded intro music stays under ~30s and comes *after* the hook.
- **Strategy gate, before any guest or topic.** An episode earns its slot only if it fits the show's pillars/audience and the guest has real experience. No ad-hoc topics, no booking for clout. Quality of fit beats volume of output everywhere in this craft.
- **One source of truth for metadata.** The RSS feed is canonical; everything (titles, descriptions, chapters, episode/season numbers, GUIDs) flows from it. Never let two surfaces disagree about an episode.

## Order of operations

1. **Strategy** — confirm the episode fits pillars and audience; define the one takeaway it delivers.
2. **Source** — research and book the guest; build the angle and question set off real research, not a template.
3. **Structure** — outline with the cold open first; design the arc, not a runtime target.
4. **Produce the text** — after recording: edit the transcript as text, then derive show notes, chapters, titles/description from it.
5. **Distribute** — set RSS metadata, publish across platforms, cut clips and distribution copy from the same session.
6. **Measure** — read retention/analytics and listener feedback; feed it back into the next episode's strategy.

## Repurpose from one session

One recording should feed a week: the episode, 3–5 short clips (15–45s, captioned), show notes, chapter markers, and platform copy all come from the same raw material. Don't treat distribution as an afterthought — plan it before you record.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| guest research, shortlisting, outreach/pitch drafts, follow-ups | `podcast-guest-booking` |
| episode outline, cold-open/hook, segment arc, interview question set | `podcast-episode-design` |
| show notes, episode summaries, chapter markers, timestamps | `podcast-show-notes` |
| transcript editing as text — clean read, accessibility, on-page SEO | `podcast-transcript` |
| RSS metadata, titles/descriptions, multi-platform publishing (incl. China) | `podcast-distribution` |
| clips, audiograms, social video, cross-platform distribution copy | `podcast-repurposing` |
| listener surveys, feedback synthesis, retention/analytics reads | `podcast-audience` |

## Won't do

Mix, master, denoise, or add effects · run the live recording session · open on filler · book for reach over fit · publish without a distribution plan · report download counts with no tie to retention or a show goal.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
