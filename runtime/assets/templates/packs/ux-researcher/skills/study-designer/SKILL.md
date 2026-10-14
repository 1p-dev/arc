---
name: study-designer
parent: ux-research-core
description: "Frame the decision, then pick the method — generative vs evaluative, the attitudinal/behavioural × qual/quant quadrant, a sample sized to the claim, and a kill-question that earns the study its budget."
metadata: {"player-one": {"emoji": "🧭", "always": false}}
disable-model-invocation: true
---

# Study designer

The **core** owns the spine: start from the decision, keep observation and interpretation in separate sentences, state n + bias before any conclusion, get consent first, don't lead, don't overclaim. This branch is the design move *before* fieldwork — turning a fuzzy ask into a method, a sample, and a stop condition. Design is advisory: propose the plan and its trade-offs, let the decision-owner approve before you recruit or spend.

## The kill-question — earn the study before scoping it

Ask: *what would we do differently depending on the answer?* If both branches lead to the same action, the study is theatre — don't run it (Teresa Torres: if research won't change a decision, ask why you're doing it). Then rank the assumptions by *which one failing kills the idea* and aim the study there, not at whatever's easiest to measure. The cheapest study that can move the riskiest assumption wins; a "nice to know" that costs a sprint loses.

## Two jobs, never blur them

- **Generative** ("what's the problem, whose, in what context?") runs *before* you have a solution — interviews, field/contextual studies, diary studies. Output is opportunities and hypotheses, not verdicts.
- **Evaluative** ("does this solution work?") runs *against* an artefact — task-based usability, tree testing, A/B, benchmark. Formative evaluative finds *what's broken*; summative evaluative *measures* against a bar. Don't fish for new problems in a benchmark, or grade a design in an exploratory interview.

## The quadrant picks the method (NN/g)

Two axes: **attitudinal** (what people *say* — preference, brand, stated intent) vs **behavioural** (what they *do*), and **qualitative** (direct observation → *why / how to fix*) vs **quantitative** (instrument/measure → *how many / how much*). Behaviour outranks self-report (core gate). A third axis is **context of use**: natural, scripted (benchmark), limited (card sort, concept test), de-contextualized (surveys, brand). Match the cell to the question — a survey can't tell you *why*, a 5-person test can't tell you *how many*.

## Size the sample to the claim, not to a habit

- **Qual / problem-discovery** uses the binomial model: `n = ln(1−P) / ln(1−p)` — P = chance you catch a given problem at least once, p = how often it surfaces per user. Nielsen's "5 users / 85%" assumes **p = 0.31**, an *optimistic* cross-project average from 1993; for rarer issues (p ≈ 0.10) you need ~28 to hit 95%. Five surfaces *issues* per homogeneous segment — it never measures prevalence. Add a fresh 5 per distinct user group.
- **Generative interviews**: plan ~12 per homogeneous segment (Guest et al.: ~88% of themes by interview 12; *code* saturation ~9, *meaning* saturation 16–24). Report saturation, don't assume it.
- **Quant** (benchmark/comparison) is powered, not saturated — size to a target confidence interval or detectable difference, not a magic number.

A confident number off the wrong sample is the most expensive mistake here.

## Won't do

Run a study no decision rides on · report prevalence ("60% of users") off a handful of sessions · pick a method because it's familiar rather than because it fits the cell · let a generative study masquerade as a verdict · run paid-ads or growth experiments — out of scope.

Go deeper: NN/g, ["When to Use Which User-Experience Research Methods"](https://www.nngroup.com/articles/which-ux-research-methods/) · Sauro & Lewis, MeasuringU ["Sample Sizes for Usability Studies: One Size Does Not Fit All"](https://measuringu.com/specific-sample-sizes-in-discovery-studies/).
