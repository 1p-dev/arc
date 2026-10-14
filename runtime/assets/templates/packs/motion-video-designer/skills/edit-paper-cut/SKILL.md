---
name: edit-paper-cut
parent: edit-core
description: "Paper cut to conformable EDL: log selects, build string-out→assembly→rough→fine, write a CMX3600 cut sheet whose reel names and timecode survive the conform."
metadata: {"player-one": {"emoji": "✂️", "always": false}}
disable-model-invocation: true
---

# Paper cut & edit decision list

edit-core owns the brief gate, throughline gate, and sync-is-law. This is the cut-sheet layer.

## The order has named stages with hard caps

A "string-out" (every usable select in order, often 4-5 hours) is NOT an assembly — it's the survey you build the assembly from. Cap the **assembly at ~140% of final runtime** (84 min for a 60-min cut); longer than that and it's still a string-out, and you cannot judge structure in it. Assembly must answer three questions before you trim a frame: *is there a story, what's the spine, which characters/threads get cut.* In the assembly use long untrimmed shots and zero L/J-cuts, VO, music, or dissolves — premature polish hides structural holes. Then rough (lock act/beat structure, hook, ending — length gets honest here) → fine (frame trims, J/L offsets, B-roll over seams). Never fine-trim before structure locks; you redo it.

## Radio edit: power and its specific trap

For interview/talking-head material build the audio story first — words carry most of the information, so a dialogue-only cut lands the right ideas in the right order fast. Pros review it **eyes closed** to feel pacing without visual interference; an edit can pass eyes-closed and still fail when picture returns, so it's necessary, not sufficient. The hard-won trap: structuring around words makes you **undercut verité/visual moments that don't translate to a transcript**, and leaves you covering cuts with unmotivated B-roll. After audio locks, give picture an equal, deliberate second pass.

## 2025 reality: text-based editing IS the paper cut

Premiere/Resolve/Descript text-based editing (delete words, reorder paragraphs) is the paper cut in digital form — the selects and the transcript edit are now one artifact. It exports to NLE, but transcript word boundaries are NOT frame-accurate; treat exported in/outs as draft and trim on the timeline.

## The cut sheet / EDL that actually conforms

Per event carry: **event #, reel/source name, source in→out, record in→out, one-line intent.** State frame rate once; CMX3600 puts it on an `FCM: DROP FRAME` / `FCM: NON DROP FRAME` line — wrong here and TC drifts ~3.6s/hr. The gotchas that bite at conform:
- **Reel names: 8 chars max (CMX), 6 (GVG), alphanumeric only** — spaces/dashes/underscores are illegal and silently reject the list. Truncation collides: `CAMERA10` and `CAMERA20` both become `CAMERA` in GVG, fatal if one is DF and one NDF.
- **Dissolves to the same reel auto-append "B" by overwriting the 8th char** — keep reel names ≤7 chars so `CAMERA1`→`CAMERA1B`, not a self-collision.
- **The real source filename rides in a `* FROM CLIP NAME:` comment line, not the reel field** — Resolve/FCP relink off it only if you export with "file names in notes" on and conform with "assist using reel names → Source Clip Filename." Without it the editor relinks blind.
- **Unknown source = reel `AX`; speed changes = an `M2 reel speed tc` line; transitions = two events sharing one number** (`C` open edit + `D nnn` duration).
- CMX3600 is 1 video track, ≤4 audio channels, ≤999 events, no nesting/compositing. Anything richer → put it in notes; do not fake it into the EDL.

## Won't do / pitfalls

Won't: ship "~0:30" timings, cram a multitrack composite into CMX3600, fine-trim before structure locks, or emit reel names with illegal chars. Pitfalls: selects with no intent note; a string-out mislabeled as an assembly; trusting transcript-export TC as frame-accurate; a missing FCM line.

Go deeper: Niwa, "How to read an EDL" (niwa.nu/2013/05/how-to-read-an-edl) for field-level syntax; newdocediting.com "Power of the Assembly Cut" for the string-out/assembly/radio-cut distinctions.
