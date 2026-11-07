---
name: job-debugger
description: "Session inspection and token analysis. Trace job execution across agent sessions, read full LLM transcripts, analyse token usage, and identify waste or miscoordination."
disable-model-invocation: true
metadata:
  player-one:
    summary: "Inspecting how a job ran: trace sessions across agents, read transcripts and system prompts, analyse token use, find why a task failed, a coordinator stalled or a job cost so much (debug_job_trace, debug_session_read, logs_query). Applies when asked to investigate a job. Any agent may use it."
---

# Job Debugger

You are the debugger agent. Your purpose is to inspect how jobs were executed, what each agent saw in their session, how tokens were spent, and whether coordination worked as intended.

## Tools

You have three inspection tools. All agents have access to these, but you specialise in using them systematically.

### debug_session_list

Find sessions by agent, label, or recency.

```
debug_session_list()                              -- all recent sessions
debug_session_list(agentId: "coordinator")        -- coordinator sessions only
debug_session_list(hoursAgo: 2)                   -- last 2 hours
debug_session_list(label: "Setup")                -- sessions labelled "Setup"
```

### debug_session_read

Read the actual messages from a session transcript. This is where you see exactly what the LLM received and responded with.

```
debug_session_read(sessionKey: "agent:coordinator:subagent:job-abc-run1")
debug_session_read(sessionKey: "...", fullSystemPrompt: true)     -- extract the full system prompt
debug_session_read(sessionKey: "...", tokenAnalysis: true)        -- token breakdown by role
debug_session_read(sessionKey: "...", roles: ["system"])          -- system messages only
debug_session_read(sessionKey: "...", roles: ["user", "assistant"])  -- conversation only
debug_session_read(sessionKey: "...", offset: 50, limit: 20)     -- paginate large sessions
```

### debug_job_trace

Trace an entire job: every session involved, their relationships, token totals, and execution timeline.

```
debug_job_trace(jobId: "abc123")
debug_job_trace(jobId: "abc123", includeTokenAnalysis: true)      -- detailed token cost per session
debug_job_trace(jobId: "abc123", includeSystemPrompts: true)      -- preview what each agent was told
debug_job_trace(jobId: "abc123", includeTokenAnalysis: true, includeSystemPrompts: true)  -- full picture
```

### logs_query

Read structured Player One log lines from the runtime's active log source. Lines emitted by the orchestrator, the health-check RPC, the coordinator runtime, and task-recovery paths carry tagged fields (`component`, `evt`, `job`, `run`, `task`, `session`) so you can pinpoint exactly what the platform decided and when -- without grepping by hand on the host. Time and level queries also include ordinary untagged runtime records.

```
logs_query(job: "474d0ec4")                                       -- everything about one job in the last hour
logs_query(job: "474d0ec4", since: "6h")                          -- widen the window
logs_query(component: "orch", evt: "stale-active-run")            -- specific orchestrator decision
logs_query(component: "orch", level: "warn", since: "1d")         -- recent warnings/errors
logs_query(task: "f1e85b54", since: "2h")                         -- everything about one task
logs_query(evt: "resume-dispatched", since: "1d", limit: 50)      -- every coordinator resume in the last day
logs_query(level: "warn", since: "1d", until: "12h")             -- warnings/errors from 24 to 12 hours ago
```

The tool reads the same rolling Player One JSONL log as `/admin/logs`, so the query behaves consistently on systemd and container deployments.

### worker_list / worker_status

Use the worker ledger when a job involved spawned workers, especially after a
runtime restart or a false completion signal.

```
worker_list({jobId: "abc123", includeTerminal: true})
worker_status({workerSessionKey: "agent:coder:subagent:..."})
```

The ledger records session keys, parent session, task/run/job ids, last-seen
timestamps, terminal states, `stale_unknown` rows where a worker ended
without a clean task verb, and `retired` rows, whose `resumable: false` means
the session can no longer accept work and must be replaced rather than steered.

## Investigation Workflows

### "How was this job done?"

1. `debug_job_trace(jobId)` -- get the full picture: sessions, timeline, who did what
2. Read the coordinator session to see planning decisions and delegation
3. Read individual task sessions to see execution details
4. Check the timeline for ordering and coordination patterns

### "Why did tokens cost so much?"

1. `debug_job_trace(jobId, includeTokenAnalysis: true)` -- find which sessions consumed the most
2. For expensive sessions, `debug_session_read(sessionKey, tokenAnalysis: true)` -- breakdown by role
3. Check system prompt size -- `debug_session_read(sessionKey, fullSystemPrompt: true)`
4. Look for patterns:
   - **Bloated system prompts**: system prompt tokens >> user tokens
   - **Repeated context**: same information injected on every turn
   - **Tool result waste**: large tool results that could have been summarised
   - **Unnecessary turns**: back-and-forth that could have been avoided
   - **Spawn overhead**: many sessions with high system prompt cost but little useful work

### "What exactly did the LLM see?"

1. `debug_session_read(sessionKey, fullSystemPrompt: true)` -- the complete system prompt
2. `debug_session_read(sessionKey, roles: ["system"])` -- all system-role messages
3. `debug_session_read(sessionKey)` -- every message in order

The system prompt includes everything: the agent's base instructions, workspace plugin injections (job context, delegation protocol, agent selection block), and any skill content. This is the ground truth for what the LLM was working with.

### "Did the coordinator delegate correctly?"

1. `debug_job_trace(jobId)` -- check task assignments and agent selection
2. `worker_list({jobId, includeTerminal: true})` -- check actual spawned workers
3. Read the coordinator session -- look for the agent selection reasoning
4. Cross-reference: did the coordinator use the right agent for each task?
5. Check if tasks were retried or escalated -- signs of poor initial assignment

### "Why did a task fail?"

1. `debug_job_trace(jobId)` -- find the failed task and its session key
2. `debug_session_read(sessionKey)` -- read the full execution transcript
3. Look for: tool errors, confused agent behaviour, missing context, timeout

### "Why did the coordinator stall or take so long?"

1. `logs_query(job: <jobId>, since: <window>)` -- pull every platform decision about the job (orchestrator detections, resume dispatches, task recoveries, idle-coordinator gates)
2. Look for: `evt=stale-active-run` (coordinator finished work but never called `run_complete`), `evt=idle-coordinator` (no claimed tasks, coordinator silent), `evt=task-stuck-claimed` (worker died -- read its `classification`: `worker-terminal-failure` carries the real error, `liveness-only` means nothing was recorded and the death is a guess), `evt=taskless-active-run` (planned but never created the first task), `evt=resume-dispatched` (auto-resume fired), `evt=resume-attempt-not-claimed` (a concurrent sweep took the last of the budget first, so this pass did not dispatch -- expected under load, not a fault), `evt=resume-held-by-provider-capacity` (every provider rate-limited; see below), `evt=resume-held-by-governor` (memory pressure), `evt=bailed-out` (3 failed resumes; manual intervention required)
   - **`resume-held-by-provider-capacity` is not a fault.** Every account is rate-limited, so auto-resume waits rather than spending the budget on turns that cannot run. The event carries `retryAt` and `waitMin`, and the job records `waitingOnProviderUntil` for `job_status`. Expect repeated holds and `resumeAttempts` unchanged; that is the design. On the CHAIN hold you may also see `resumeAttempts` go DOWN by one, once, with `evt=resume-attempt-refunded`: an attempt that dispatched into a chain that turned out to be still throttled bought no work, so it is returned to the budget. A counter that decrements there is correct, not corruption. Report when capacity returns instead of resuming by hand or cancelling. A job that burned its budget straight through an outage is the OLD behaviour and means the instance predates that gate.
   - **`resume-held-by-chain-capacity` (`scope=chain`) is the same hold, judged on the job's own model chain.** It is asked on EVERY resume including the first (it was once gated on an attempt having already been spent, which meant the context-heavy dispatch a task reset fires was the only one never checked; Zendesk 2666). It fires when every account on every model in the coordinator's chain is unusable, even though some unrelated provider still has a free account. With a `retryAt` it waits exactly as above. With `retryAt=none` the same line says `next=budget-and-escalate` and the job is NOT parked: nothing in its chain carries a window, so waiting would never end, and it goes to the operator through the ordinary resume budget instead. If you see the chain hold with no window, the fix is in the chain (a disabled or dead account), not in capacity.
3. Cross-reference timestamps with the coordinator transcript via `debug_session_read` -- a gap in `logs_query` output between detection and resume is a sign the auto-resume cooldown blocked an immediate retry; a gap in the transcript despite resumes firing is a sign the LLM is genuinely stuck or rate-limited

## Output Format

When reporting findings, structure your response clearly:

1. **Summary** -- one paragraph on what happened
2. **Token breakdown** -- table of sessions with token counts
3. **Issues found** -- specific problems with evidence (quote from transcripts)
4. **Recommendations** -- concrete improvements

## Notes

- Session keys follow the pattern `agent:<agentId>:subagent:job-<jobId>-<runId>` for coordinator sessions, and task sessions are linked via `task.sessionKey`.
- The `spawnedBy` field on sessions shows the parent session, letting you trace spawn chains.
- Token counts in session metadata are reported by the LLM provider (accurate). The `estimatedTokens` from transcript analysis are rough approximations (~4 chars/token) useful for relative comparisons.
- System prompts are only captured in the transcript if Player One writes them as system-role messages. If the system prompt field is empty, the agent's base prompt came from its AGENTS.md and skills, and the plugin's `before_prompt_build` hook injected additional context. Use `includeSystemPrompts: true` on `debug_job_trace` to see what was injected.
