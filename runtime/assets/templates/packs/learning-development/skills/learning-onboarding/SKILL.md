---
name: learning-onboarding
parent: learning-core
description: "New-hire onboarding and ramp — sequence 30/60/90 to time-to-competence with real signals, not a week-one firehose."
metadata: {"player-one": {"emoji": "📋", "always": false}}
disable-model-invocation: true
---

# Onboarding and ramp

The generic ADDIE/Kirkpatrick scaffolding lives in `learning-core`. This is the part that's counterintuitive or learned the hard way. Onboarding's job is to compress *time-to-competence*, not to deliver content. Most programs fail by over-engineering, not under-investing.

## The window is brutally short
The quit decision is made far earlier than the resignation. ~20% of turnover happens in the first 45 days; ~30% of new hires leave inside 90 days; ~86% decide how long they'll stay within the first six months — often in week one. So front-loaded *belonging and clarity* beats front-loaded *information*. Day 1 is access, intros, and a real (tiny) task — not a slide deck. If someone can't do meaningful work because a credential/tool/access is missing on Day 1, that's the single biggest fixable failure.

## Design backward from "what good looks like at 90 days"
Before Day 1, write the 30/60/90 goals *in role-specific behavioral terms* ("can triage a P2 ticket unassisted by day 60"), not topics covered. Vague milestones are the most common structural defect. Then sequence to those goals — survival (find help, ship one trivial thing) → core workflows (assisted) → independence → measurable output. The plan is a living conversation revisited at each checkpoint, not a filed document.

## The Day 31–60 dropout is where programs silently die
Formal training ends, buddy check-ins taper, and the new hire is alone *exactly* when they most need calibration. This is the predictable gap — protect manager time for weekly check-ins through day 90, not just week one. The 90-day review is the checkpoint teams skip most and regret most; it's where you catch a fixable problem while there's still runway.

## Real ramp signals, not orientation-completion
For engineering: **time-to-first-merged-PR** is the truest health metric — top teams 3–5 days, median 2–3 weeks. If your pipeline can't get a new hire to a *merged* PR (even a one-line doc fix) in five business days, fix that before anything else — the point is walking the full pipeline with a human reviewer, not the code. Generalize the pattern: one visible shipped output in 90 days beats quiet excellent work, and beats any completion checkbox.

## Buddy frequency is the dosage that matters
Microsoft's data: a buddy met 1×/90 days → 56% say they ramped faster; 2–3× → 73%; 4–8× → 86%; >8× → 97%. The benefit scales with *interaction count*, so mandate cadence, not just an assignment. Manager engagement is the strongest single predictor: actively-engaged managers make an exceptional experience 3.4× more likely.

## Onboarding is the test of your docs (curse of knowledge)
Whoever writes the onboarding doc has internalized every unwritten rule and omits exactly what's non-obvious to a beginner. So make "improve the onboarding docs / document the flow you just struggled with" the new hire's first real task — it ships value, walks the pipeline, and repairs the gap while it's still visible. Gaps get filled by interrupting senior people; that cost is invisible but large.

## Cohort vs 1:1 is an economics decision
Class-based onboarding only pays off at ~10 hires/month; below that, materials go stale before second use — do personalized 1:1. Keep ownership in the function (engineering owns eng onboarding), not centralized HR, which optimizes consistency over effectiveness. Design the program for sustainable long-term operation, not launch-week enthusiasm.

Go deeper: Will Larson, "Running your engineering onboarding program" (lethain.com/engineering-onboarding-programs); Microsoft WorkLab buddy-system research (microsoft.com/en-us/worklab).
