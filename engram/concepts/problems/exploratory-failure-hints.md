---
created: 2026-05-22
updated: 2026-05-22
---
# Exploratory Failure Hints

Expected exploratory failures should not trigger "save this lesson" hints.

## Rule

Only surface memory-writing nudges when a failure is surprising, reusable, and actionable. Probes that intentionally test a boundary, feature detection that expects some misses, or validation sweeps that deliberately generate negative cases should stay quiet.

## Why

Broad failure detection trains agents to save noise. The hint itself becomes distracting when the failure was part of the plan.

## Criteria

Add a new suppressible failure code only when the code has a narrow meaning and the caller can prove the failure was exploratory.
