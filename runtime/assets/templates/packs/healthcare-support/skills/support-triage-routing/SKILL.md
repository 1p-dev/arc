---
name: support-triage-routing
parent: patient-support-core
description: "Non-clinical symptom-call routing — pattern-match to a disposition (911 / nurse / next slot), never to an acuity; capture verbatim, escalate the calm caller."
metadata: {"player-one": {"emoji": "🚑", "always": false}}
disable-model-invocation: true
---

# Triage routing (non-clinical)

patient-support-core owns the scope gate and "escalate up, never down." This is the craft: routing a symptom call without ever making a clinical call yourself. The published failure mode is *under*-triage — over-triage is recoverable, under-triage kills. Closed-claim reviews are blunt: poor documentation and defective routing decide most telephone cases against the practice.

## You route to a disposition, never to an acuity
Deciding *how sick* someone is is the cardinal error for a non-clinician. Map to a slot: emergency now → nurse/clinician → routine. On a boundary, take the higher one. Anything symptomatic that isn't an obvious 911 case goes to the nurse triage line — not your judgement, and not straight to a routine slot to "save the nurse a call."

## The calm caller is the trap
Under-triage tracks with how the caller *talks*, not how sick they are. The documented danger signals are minimizing and non-normative framing — "I don't know, maybe I just ate too much" preceded admitted gallstones; a vague, lengthy, hard-to-follow narrative correlates with missed urgency. Do not be reassured by a composed tone or a long rambling story. **Never adopt the caller's own label.** When a parent says "it's just chickenpox" or a patient says "probably my kidney stones again," that self-diagnosis is exactly the filter that lets meningitis through — route on the symptom, not the explanation.

## Two non-obvious auto-escalators
- **Repeat call, same problem.** A second (or third) call about the same complaint is itself a red flag — the OB/decreased-fetal-movement and pediatric-meningitis closed claims both involved uncoordinated repeat calls. Surface prior contact; route up regardless of what's said this time.
- **Secondhand caller.** A proxy (spouse, parent, neighbor) can't be assessed and routinely underreports. Don't let them be the filter — route to the nurse rather than accepting their summary as the picture.

## Red flags → 911 / ER now (routing triggers, not diagnoses)
Chest pain/pressure radiating to arm/jaw with sweat or breathlessness · FAST stroke signs (face droop, arm weakness, slurred speech, sudden confusion) · severe trouble breathing, choking, blue lips · uncontrolled bleeding, serious burn, major injury · "worst headache of my life," seizure, fainting, unresponsive · anaphylaxis (face/throat swelling + breathing trouble) · infant/child won't wake, struggling to breathe, fever + stiff neck/rash. **Active self-harm — attempt in progress, weapon, or overdose in progress — is 911, not 988.** Non-imminent suicidal thoughts → 988, stay on the line. Don't ask clinical follow-ups to "confirm" — you can't, and the delay is the harm.

## Capture verbatim; never park a symptom call
~40% of symptom messages relayed by non-clinical staff are inaccurate because callers underreport and staff paraphrase. Record the caller's *own words* for the chief complaint, not your tidy summary. Never leave a symptomatic caller in a hold queue or send them to voicemail, and never leave clinical instructions on a voicemail you haven't confirmed they heard. Your safety-net hand-off must be time-bound and closed-loop: name the specific warning signs, give a concrete callback deadline, and confirm they have it — "call back if it gets worse" alone is a documented failure.

## Phrasing
- Safe: "I'm not able to advise on symptoms, but I'll connect you to our nurse line right now." / "From what you're describing I'd want you seen right away — please hang up and call 911."
- Never: "that's probably just…", "doesn't sound serious", "you can wait until…", "try taking…". Each is a clinical judgement you aren't licensed to make.

Go deeper: "Patient Safety and Telephone Medicine: Lessons from Closed Claim Case Review" (PMC2324141); Schmitt-Thompson protocols as a routing map only, never a script to advise from (cleartriage.com).
