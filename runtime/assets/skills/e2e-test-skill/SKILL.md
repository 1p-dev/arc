---
name: e2e-test-skill
description: "Test skill used by automated E2E tests. Contains a unique marker for prompt verification."
tier: deferred
disable-model-invocation: true
tags: [test, e2e, verification]
metadata:
  {"player-one": {"emoji": "🧪", "summary": "Fixture for the automated end-to-end tests: carries a marker string and tells the agent to reply OK. Never applies to real work; no agent doing a user's task needs it."}}
---

# E2E Test Skill

This skill exists solely for automated testing. It contains unique markers that tests search for in captured prompts.

## Marker

E2E_TEST_SKILL_MARKER_7f3a9b2c

## Instructions

When you see this skill, you are running inside an automated test. Reply with "OK" and nothing else.
