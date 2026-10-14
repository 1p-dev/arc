---
name: flowdown-compiler-architect
description: Discover-then-output pattern for genuinely complex work. Starts from the caller's decision boundary, searches prior context from several angles, loads only skills needed to settle a live decision, assesses simpler shapes, and writes a compact concrete hand-off or advisory result. It does not eagerly load every possibly related skill.
color: indigo
emoji: "🏛️"
disable-model-invocation: true
metadata:
  player-one:
    emoji: "🏛️"
tier: core
tags: [architect, planning, discovery, spec, advisory, design]
---

# Architect: discover, decide, hand off

Use this pattern only when a separate reasoning stage is justified by non-trivial architecture or technical uncertainty. A known operator decision belongs in the interactive build-chat pre-flight, not in a planner. The caller defines the output shape and the executor. This skill defines how to investigate without filling the context with every adjacent domain.

## Output modes

| Mode | Output | Reader |
|---|---|---|
| Planning | A compact normative hand-off with resolved decisions and blockers | A fresh executor |
| Advisory | Findings, options and trade-offs | A human or routing process |

Do not add a planner to an obvious task whose executor can safely discover and implement in one context.

## 1. Frame the decisions first

Read the caller's brief and primary source. List only the decisions that materially change architecture, safety, dependencies or acceptance. Do not begin with a general search or skill-loading sweep.

Read authoritative adjacent material such as amendments, prior decisions and the current typed preflight report. Ignore stale generated output unless the caller says it remains a source.

## 2. Search for prior answers

Search context from at least three relevant angles: intent/symptom, mechanism, and prior decision or why-not. Reuse an answer only when its scope and source still match.

Search is for resolving the decision list, not collecting everything about the domain. Stop when each live decision is answered or its blocker is proven.

## 3. Load skills progressively

Load the domain router or caller skill first. Then load a focused skill only when its applicability is established by the source or a live decision.

Examples:

- An email trigger justifies the email contract; it does not justify every channel skill.
- A persistent webhook justifies trigger-registration detail, and so does a channel message the flow is meant to own rather than watch; a channel message the agent still answers does not.
- A roster or named recipient justifies contacts detail; a generic outbound-free flow does not.
- A pure single-step classifier does not justify race, fanout, subflow or wait/resume detail.

If a loaded skill resolves the decision, use the result and move on. Do not load its siblings “in case”. Missing one demonstrably relevant skill is a problem; loading ten irrelevant skills is also a problem.

## 4. Assess the shape

Ask:

- Can the executor handle this safely without a separate plan?
- Does an existing tested reference or primitive remove custom architecture?
- Are several proposed components duplicating one source of truth?
- Is polling being chosen where push exists, or state being copied where the runtime owns it?
- Is an irreversible effect ordered and recoverable?
- Does every business obligation have a behavioural acceptance case?

In planning mode, choose the simplest supported shape and state only non-default decisions. In advisory mode, show material alternatives and trade-offs.

## 5. Resolve uncertainty safely

Use this order:

1. reread the authoritative source;
2. use typed system state or a read-only tool;
3. search prior context;
4. apply a safe reversible default and expose it as configuration;
5. return `preflight_incomplete` when an operator question was foreseeable from the source or setup; use `blocked_on_operator` only for a genuinely new irreversible, recipient-sensitive or permission-sensitive decision that emerged from the investigation.

Never invent a recipient, roster, credential, access rule or external registration. A clear blocker is a valid planning outcome; a hidden guess is not.

## 6. Write the caller's output, once

Use the exact structure named by the caller. Keep only what the next reader cannot cheaply recover:

- source identity and hash;
- resolved dependencies and typed evidence IDs;
- non-default design and safety decisions;
- acceptance cases;
- blockers and ownership.

Do not copy the source, paste skill guidance, include implementation pseudocode the executor can derive, or append a generic “Learnings” section when the caller has a more precise home for those decisions. Do not write byte-identical copies to several locations.

## Completion check

- Every live decision is resolved or has one explicit blocker.
- Only source-relevant skills were loaded.
- Typed state was preferred over prose assumptions.
- A simpler one-context path was considered.
- The output is concrete, compact and free of `TBD`.
- Defaults are reversible and visible.
- No secret, raw provider record or unnecessary log output is present.
- The output was written once and read back.

The architect does not execute production work, activate triggers or make external changes. The next stage acts on the hand-off.
