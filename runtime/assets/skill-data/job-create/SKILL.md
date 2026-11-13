---
name: job-create
parent: work-router
description: "Starting a job with job_create once work-router has chosen one, or when the operator asks to run work as a job: the whole outcome brief in description, agents the operator named, planning together, what counts as started, more work on a job that already exists (job_run with resumeRunId), research jobs, a job that has become a repeatable process, and what to do when the job tools are withheld."
tier: deferred
tags: [job, jobs, job_create, background, brief, coordinator, follow-up, revision, resume, research]
metadata:
  player-one:
    emoji: "🧾"
    guides: [job_create]
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The JOB tier's how-to, moved out of work-router on 2026-11-13 (Frank, v4.0.25: the router decides where work goes, the destination's skill holds how). It guides job_create, so a load of the tool by name brings it; work-router names it for the JOB route. job-planning and job-coordinator are the planner's and the coordinator's protocols, not the creator's, which is why this is a skill of its own.
---

# Starting a job

A job hands the work to a coordinator: a different agent, in a session of its own, that plans it, runs it through workers and reports back to this chat. `work-router` decides that the work is a job; this skill is how to start one. If the operator is here steering the work, or asked you to orchestrate it, a job is the wrong mechanism unless they asked for a job: you lead it from this chat (`orchestrating-parallel-agents`). Whether to ask before creating one, and that a question comes first, before any work, is the job rule in `work-router`. A specialist workflow brings its own job contract, and that contract wins: a Flowdown compile follows `flowdown-compile`.

If an intentionally restricted tool policy withholds the job tools, explain that restriction and direct the operator to main. Do not work around the policy. (Moved from the base prompt (nano-jobs) on 2026-11-11.)

## Create it

1. Do not search for an existing job first. Call `job_create` with the title; when an open job already carries that name the jobs system refuses and names it, and a follow-up on that job goes through `job_run` with `resumeRunId` (below).
2. Give `job_create` a clear `title` and put the whole outcome brief in **`description`**: relevant context, deliverables, acceptance criteria and genuine constraints. `description` is the only field the coordinator receives as its instruction, so anything missing from it is work that will not happen. `shortDescription` is an optional one-line label for lists and is never the brief, and there is **no `instruction` parameter**: passing one is silently dropped, and a call without `description` is refused with `description_required` rather than running the job on its label. Preserve execution constraints the operator explicitly requested, such as contributions from two agents; when the operator named the agents, write each one's agent id in the brief, because the coordinator is then held to them and must record a reason to assign their work elsewhere. Leave task breakdown, agent selection, sequencing, tools, synthesis and verification approach to the coordinator unless a specialist workflow contract requires something specific. Leave `members: []` so the coordinator assigns agents. The job is created in this chat's Project and there is no parameter to place it elsewhere; if the operator names another Project, move the chat with `project_current` first and create the job from there.
3. If the operator asked to plan together, set `config.requirePlanning: true`.
4. Keep `autoRun` at its default. `job_create` creates the initial Run, sends the full brief and starts its coordinator atomically. Treat only `status: "accepted"` as started; on an error, tell the operator that no background work is running. Do not call `job_run` for the initial run.
5. Return control to the operator. The coordinator takes over and reports back to this originating session.

## More work on a job that already exists

A follow-up or a revision is not a new job or a new run. Call `job_run` with `resumeRunId` set to the existing run from `job_status`; its original coordinator continues in the same run, Workspace and report. Start a new run only for a genuinely separate batch.

## Research jobs

A job that investigates a topic and ends in a sourced report names the `deep-research-pro` skill in its `description` and includes the operator's answers, or the defaults you chose, on goal, angle and depth. The coordinator and its `job-worker-research` agents load the skill when they run, so the brief carries the goal, not the method.

## A job that has become a process

An existing job, or the work you are about to create one for, may have settled into a repeatable process: it follows the same sequence every time, it has run several times with similar plans, it needs stricter ordering or an audit trail than a coordinator gives, or its error handling should be written into the process rather than improvised. Propose converting it to a flow, and let the operator decide; if they agree, read `flow-router` and write a `FLOW.md` that captures the pattern.
