---
created: 2026-02-25
updated: 2026-02-25
---
# Coordinator Agent (Single)

Dedicated `coordinator` agent defined in `openclaw.json`. Not the main agent doubling as coordinator.

## Decision

Explored multiple specialised coordinators (coordinator-general, coordinator-code, coordinator-research, coordinator-agent) but collapsed back to a single `coordinator` agent. The multiple-coordinator approach was too complicated for the current stage.

## Key principle

The coordinator never does work itself. It only plans, delegates, and tracks.

## Implementation

- Added `coordinator` entry to `openclaw.json`
- Created agent workspace files: `AGENTS.md` (instructions) and `registry.md` (list of all 25+ available agents with capabilities)
- The registry gives the coordinator visibility into which agents exist and what they can do

## Relationship to self-selection problem

This directly addresses the agent self-selection problem (where agents always pick themselves as coordinator). By having a dedicated coordinator agent with an agent registry, it knows who to delegate to. However, the `job_create` tool still needs the creating agent to explicitly specify the coordinator -- the agent registry in the workspace helps but does not fully automate selection.

## UI routing fix

Fixed coordinator chat routing in `ui/src/pages/Index.tsx`: derived `effectiveAgentId` from the session key instead of using the dropdown agent selection. The gateway was rejecting requests where `agentId` did not match the session key agent prefix.
