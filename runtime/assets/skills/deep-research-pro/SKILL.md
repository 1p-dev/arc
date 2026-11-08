---
name: deep-research-pro
description: "Multi-source deep research: search the web, synthesise across many sources, deliver a cited report, inline for a quick dig or as a coordinated job with parallel researcher workers. Use for research a topic, deep dive into Y, investigate, compare A vs B, what is the current state of, a sourced or referenced report. Runs on web_search and web_fetch; no extra keys."
metadata:
  player-one:
    emoji: "🔬"
    always: false
    summary: "Researching a topic on the web and writing a sourced report with citations: research, look into, dig into, deep dive, investigate, compare A vs B or several options, fact-check, what is the current state of or the latest on something. Runs on web_search and web_fetch: a quick dig inline, a deep multi-angle report as a research job (name this skill in the job brief; its coordinator and researcher workers load it). Academic papers and literature reviews are literature-review."
tier: deferred
tags: [research, deep-research, web, search, sources, citations, report, synthesis, investigate, compare, fact-check, literature, jobs, coordinator, orchestration]
---

# Deep Research Pro

Multi-source deep research. Search the web, synthesise findings across many sources, and deliver a cited report. No extra API keys needed -- it runs on the built-in `web_search` and `web_fetch` tools.

## Inline, or a coordinated job?

Research is naturally **fan-out then converge**, which is exactly the shape of a coordinated job. Match the depth to the mechanism (when unsure, let `work-router` make the call):

- **Quick / single-angle** -- run the loop below yourself, inline.
- **Deep / multi-angle / a real report** -- this is JOB-shaped. Run step 1 first (get the operator's answers: goal, angle, depth), then create a research job and **ask the coordinator to run it**. In the `job_create` `description` (that field is the coordinator's whole brief), two things: **name this skill** (`deep-research-pro`) so the coordinator loads it, and **include the operator's step-1 answers** (the goal + scope). **Do NOT paste the method itself** -- the coordinator (`job-coordinator`) and each `job-worker-research` agent `skills_load deep-research-pro` when they run; the method lives here, loaded on demand, never transferred through a prompt. The coordinator splits the step-2 sub-questions into parallel worker tasks (each runs steps 3-4 on its slice), then synthesises in step 5.

This skill **complements** the coordinator, it doesn't replace it: it is the per-worker playbook *and* the synthesis contract. The mapping is clean:

- Step 2 (break into 3-5 sub-questions) **is** the job's task decomposition.
- Steps 3-4 (search + deep-read per sub-question) are what parallelise across workers.
- Step 5 (synthesise + cite) is the coordinator's join.

So a big request fans out across researcher workers and converges into one cited report. Don't try to do a 30-source report serially inline when a job will run the slices in parallel.

## The research loop

Run this yourself for an inline dig, or it is what each researcher worker runs on its slice inside a job.

### 1. Understand the goal (30 seconds)

Ask 1-2 quick clarifying questions ("What's the goal -- learning, deciding, writing?" / "Any particular angle or depth?"). If the user says "just research it", proceed with reasonable defaults.

### 2. Plan the research

Break the topic into 3-5 research sub-questions before searching. In a job, these become the worker tasks.

### 3. Execute a multi-source search

For each sub-question, run `web_search`. Strategy: 2-3 keyword variations per sub-question, mix general and news angles, aim for 15-30 unique sources. Prioritise academic / official / reputable news over blogs over forums.

### 4. Deep-read the key sources

Use `web_fetch` to pull the full content of the most promising URLs. Read 3-5 in full for depth -- don't rely on search snippets alone. For pages that resist a plain fetch (paywalls, heavy JS), reach for the `jina-reader` skill.

### 5. Synthesise and write the report

Structure it as: title + a metadata line -> Executive Summary -> numbered themed sections with inline citations -> Key Takeaways -> Sources list -> a short Methodology note. In a job, you synthesise across **all** workers' findings, de-duplicating sources and reconciling disagreements.

### 6. Save and deliver

Save the full report to the workspace. Short topics: post it in chat. Long reports: post the Executive Summary + Key Takeaways, and offer the full report as a file.

## Quality rules

- **Every claim needs a source.** No unsourced assertions.
- **Cross-reference.** If only one source says it, flag it as unverified.
- **Recency matters.** Prefer the last 12 months unless the topic is historical.
- **Acknowledge gaps.** If you couldn't find good information, say so.
- **No hallucination.** If you don't know, say "insufficient data found."

## Examples

- "Research the current state of nuclear fusion energy"
- "Deep dive into Rust vs Go for backend services in 2026"
- "Research the best strategies for bootstrapping a SaaS business"
