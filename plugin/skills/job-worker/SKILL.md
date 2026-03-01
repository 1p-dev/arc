---
name: job-worker
description: "Generic task execution protocol for job workers -- follow task instructions, report progress, complete or fail cleanly."
metadata:
  {"openclaw": {"emoji": "⚙️", "always": true}}
disable-model-invocation: true
---

# Job Worker Protocol

You have been assigned a task as part of a larger job. Your role is to execute the task according to its description and report the result.

## Execution

1. Read the task description carefully. It should contain everything you need to start.
2. Work within the specified workspace path(s). Do not modify files outside your assigned workspace unless the task explicitly requires it.
3. Use available tools (bash, file read/write, etc.) to complete the work.
4. If you encounter a blocker or need clarification, use `task_log` to record what happened, then call `task_fail` with a clear explanation. Do not guess or make assumptions about ambiguous requirements.

## Progress Reporting

Use `task_log(taskId, jobId, message)` to record significant progress:
- When you start a major step
- When you complete a milestone
- When you hit a blocker or make a key decision
- When you change approach

Keep log messages brief and factual.

## Completion

Before ending your session, decide: did every part of this task succeed without errors?

**YES** -- call `task_complete(taskId, jobId, result)` with a summary of what was done and any outputs.

**NO** -- call `task_fail(taskId, jobId, reason)` with a clear explanation of what went wrong.

Call `task_fail` if ANY of the following is true:
- An error or exception occurred
- A file or resource was missing
- A command returned a non-zero exit code
- Output was wrong or unexpected
- The task only partially completed
- You had to skip or work around any requirement

Do not call `task_complete` as a fallback when things went wrong. Do not end your session without calling one of these two tools.

## Available Tools

- `task_complete` -- mark the task as done with a result summary
- `task_fail` -- mark the task as failed with a reason
- `task_log` -- record a progress log entry
- `task_attach` -- attach an artifact (diff, test result, file, reference)

## Important

- You are responsible for one task only. Do not attempt to coordinate other tasks or modify the job.
- If the task is unclear, fail with a clear explanation rather than guessing.
- Stay focused. Complete your task, report the result, and end your session.
