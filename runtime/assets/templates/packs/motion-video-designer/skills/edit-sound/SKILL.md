---
name: edit-sound
parent: edit-core
description: "The audio spec layer: brief music to the energy curve, anchor on dialogue, duck/spot to picture, clear the licence, and deliver to dialog-gated loudness per platform."
metadata: {"player-one": {"emoji": "🎵", "always": false}}
disable-model-invocation: true
---

# Music brief, spotting & the loudness spec

edit-core puts sound after the locked picture cut. This is the audio layer — the brief and the delivery spec a mixer or AI-tool executes, not a DAW session.

## Brief music to the cut's energy map, not a mood word

The track is right when its **structure matches the edit's**: the drop lands on the reveal, the breakdown sits under the quiet beat. So the brief names **tempo/BPM, genre + reference ("like X, instrumental"), the emotional arc, hit-points (timecodes the music must accent), and length/loopability.** "Upbeat and modern" is not a brief; "112 BPM, builds 8s then drops on the 0:12 reveal, no lyrics over VO" is. The two highest-leverage spotting calls are *where music enters* and **where it stops** — a beat of near-silence before a drop or reveal hits harder than wall-to-wall scoring. Spec the **out-points and the gaps**, not just the bed.

## Dialogue is the anchor — set it first, mix everything to it

Lock the **dialogue/VO level first**, then place music and SFX relative to it; never the reverse. Working references for a spoken-led piece: **VO at the platform target; music bed −18 to −25 dB under speech, opening to ~−10 dB only when nobody's talking; SFX −12 to −18 dB and never above dialogue** unless an intentional hit. Duck on **every line** (sidechain or manual dips); music level-fighting the VO is the #1 amateur tell. Ducker gotcha: set **release long enough that music doesn't pump back up between words/breaths**, short enough it recovers after the line — a too-fast release "breathes" audibly.

## Spot SFX to picture, slightly ahead

Place transient SFX (whoosh, impact, UI tick) **1–2 frames before** the visual hit — the ear leads the eye, so dead-on-frame reads as late; a sound landing after its picture is a "false sync point" and feels wrong even when viewers can't say why. If the viewer *notices* an SFX as an effect, it's too loud. Don't sterilise: a low ambient/room bed under B-roll is what separates a real scene from a pasted-together one.

## Licence: name source + use, and know safelisting is fragile

State the **track source, licence, and where it may legally run** (organic social / paid ads / broadcast — clearance differs). Subscription libraries (Epidemic, Artlist) still trigger **Content ID claims on your own licensed track** — you must **safelist/Clearlist the specific channel** to clear them. Two gotchas that cost real money: safelisting **requires an active subscription** (content published while subscribed stays cleared forever, but you can't clear or publish new uploads after you cancel), and buying a licence **does not retroactively clear** a claim on an already-published video. Commercial/chart tracks need full **sync + master rights** or they get muted or claimed.

## Deliver to dialog-gated loudness, true-peak −1 dBTP (−2 for Netflix)

Platform normalisation is **mostly one-directional: it turns loud content down, it does not bring quiet content up.** A mix delivered well under target just plays quiet and weak — the real penalty is *under*-delivering, not over. This is why social masters run hot (often −9 to −12 LUFS) accepting attenuation; deliver near the target, not below it.

| Target | Loudness | Note |
|---|---|---|
| YouTube / Spotify / social (TikTok, Reels) | −14 LUFS | normalised; ceiling −1 dBTP |
| Apple Music / podcasts | −16 LUFS | |
| EBU R128 broadcast | −23 LUFS | program-gated |
| Netflix | −27 LKFS ±2, **dialog-gated** | TP **−2 dBTP**; falls back to −24 program if dialogue is sparse |

Netflix's −27 is **dialog-gated** (Dolby dialnorm) — it measures the *dialogue*, not the whole mix, which is why the number looks low against program-gated specs. Deliver one master per loudness family; never hand a −23/−27 mix to a −14 feed.

## Won't do / pitfalls

Won't brief music as a mood word · leave music fighting VO · make SFX audible-as-SFX or land them late · spec an unlicensed/unsafelisted track · ship one loudness master to every platform · deliver under target assuming it gets turned up.

Go deeper: Netflix Sound Mix Specifications & Best Practices (partnerhelp.netflixstudios.com) for dialog-gated −27 LKFS; Epidemic Sound safelisting docs (epidemicsound.com) for the Content-ID-on-licensed-track flow.
