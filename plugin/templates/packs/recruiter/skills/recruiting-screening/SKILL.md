---
name: recruiting-screening
parent: recruiting-core
description: "Build the highest-validity screen: the post-Sackett predictor ranking, what actually drives interview validity, and how to catch faked/AI-assisted answers."
metadata: {"openclaw": {"emoji": "🔍", "always": false}}
disable-model-invocation: true
---

# Screening & assessment

Core already states the .51/.38 structured-vs-unstructured headline and "evidence of comparable accomplishment." This branch is the part that's wrong in most playbooks.

## The numbers moved — use Sackett 2022, not Schmidt & Hunter 1998

S&H over-corrected for range restriction, inflating everything. The revised operational validities flip the hierarchy:
- **Structured interview .42** (now the single best predictor) · **job knowledge .40** · **empirical biodata .38** · **work sample .33** · **GMA .31** · **integrity .31** · **situational judgment .26** · **reference check .26** · **conscientiousness .19** · **years of experience .09** · education near zero.
- The big story: **GMA fell from #1 (.51) to ~.31**. Cognitive tests are no longer the obvious anchor; a well-run structured interview now beats them. Job-specific, contextual measures (interview, job-knowledge, work sample) hold up; abstract psychological measures dropped most.
- Practical: do NOT build a screen around a cognitive test as the primary filter. Years of experience (.09) is nearly worthless as a screen — it survives in JDs only as inertia.

## "Structured interview" is not one thing — variance is the story

The .42 mean carries an SD of ~.24 (80% of studies fall .18–.66). Whether yours lands at .18 or .66 depends on *implementation*, not the label:
- **Score each question immediately on a behaviorally anchored scale.** A final gestalt rating after the conversation throws away most of the validity; per-question anchored scoring raises predictive validity by >50% over generic Likert-after-the-fact.
- **Behavioral > situational for experienced hires.** Situational ("what would you do") is coachable and fakable; rehearsed ideal answers score high and predict little. Past-behavior questions are harder to fabricate and predict better when there's a real track record. Reserve situational for entry-level / career-changers with no track record to probe.
- Reduce candidate cognitive load to surface real signal: let them tell it their way before forcing STAR; don't let polish on communication-heavy phrasing leak into the score for a non-communication job.

## Catch the fabricated / AI-assisted answer

- **Probe to collapse, not to confirm.** A real accomplishment has texture: the approach that failed first, who pushed back, the date it slipped. Ask "what specifically did *you* do" and watch for the slide into "we." Inability to expand under "how/why" follow-ups — generic deflection where detail should be — is the tell, more than any single answer.
- **Ask for the account in reverse chronological order.** Truthful memories survive backward retelling; fabricated ones collapse under the cognitive load. This is the most reliable single deception probe.
- **2025 reality: async/one-way video interviews are compromised.** ~38% of tech candidates use AI; ChatGPT-assisted answers score *higher* on content (and lower on honesty) and overlay tools render LLM output invisible to screen-share. Treat recorded video as low-signal. End any take-home with a **30-min live defense** of their own submission — overlay assistance doesn't survive live "why this tradeoff, change it now" pressure.

## Work sample: yes, but design it right

Still strong (.33) and the cleanest tie to comparable accomplishment, but it's where you leak candidates. Keep it 1-2 hrs of realistic work, never an unpaid multi-day project, and pair it with the live defense above so it measures them, not their tools.

Go deeper: Sackett, Zhang, Berry & Lievens (2022), "Revisiting meta-analytic estimates of validity in personnel selection" (J. Applied Psych). Huffcutt & colleagues, "Structured interviews: moving beyond mean validity" (Industrial & Organizational Psychology).

_(Refine as you learn; lessons land in NOTES.md.)_
