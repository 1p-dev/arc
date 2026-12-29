/**
 * Judge-facing summaries: jobs, runs, tasks and workers, the operator channel,
 * team messaging, teams, and the tools that provision, edit and fence agents.
 *
 * The hydrated `context_search` judge reads one of these per tool (never the
 * schema) to decide whether an agent about to do the work in its brief needs the
 * tool attached. Each says what the tool does in the agent's terms, when it is
 * the tool for the job, who may use it when that matters, and which neighbour
 * is right instead. One line, about 250 characters at most (the pin is
 * `tool-summaries.test.ts`). The lookup is `TOOL_SUMMARIES` in `../tool-summaries.ts`.
 */

export const JOB_AND_AGENT_SUMMARIES: Readonly<Record<string, string>> = {
  // ── Jobs ──────────────────────────────────────────────────────────────
  job_create:
    "Starts a new background job in this chat's Project and launches its coordinator, which plans the work and runs it through worker agents. For multi-step work that should run on its own; a quick task is done directly.",
  job_cancel:
    "Stops an active job and asks its coordinator and workers to stop. The stop is a request and lands later, so confirm with job_status. For finished work use job_close; to bring a cancelled job back use job_resume.",
  job_close:
    "Marks a job completed once its objective is met; it refuses while runs are active or plan items are unchecked. To stop work the operator no longer wants, use job_cancel instead.",
  job_delete:
    "Permanently removes finished or aborted jobs with their tasks, runs and messages from the orchestration database. Irreversible and refuses active jobs. To keep the record use job_close; to stop a live job use job_cancel.",
  job_list:
    "Lists jobs newest first with their status and coordinator, filtered by status or keywords. The tool for 'is there already a job for this?' before creating one, and for finding a job id.",
  job_status:
    "Reads one job: state, run and task counts, what needs attention and a one-line board of its tasks. What coordinators poll to follow progress. To find a job by topic use job_list instead.",
  job_resume:
    "Re-arms a stalled, bailed-out or cancelled job so its coordinator picks it up again, with runs, tasks and worker sessions intact. A job waiting on operator input is answered with job_provide_input instead.",
  job_run:
    "Starts a fresh run on an existing job and returns the coordinator prompt to pass to teammate, or reopens an earlier run for a follow-up or revision. A brand new piece of work is job_create.",
  job_provide_input:
    "Hands the operator's answer to a job that is waiting on a decision it raised with job_request_input, then resumes its coordinator. Used by the agent in the chat that created the job, not by the coordinator.",
  job_request_input:
    "For a background coordinator only: escalates a decision that only the operator can make, parks the job as pending review and reports the blocker to the creating chat. The answer comes back through job_provide_input.",
  job_workspace_repair:
    "Repairs broken workspace links on a job by re-creating registry entries for local job workspaces that still exist on disk. For a job whose workspace shows as missing or unreachable.",

  // ── Runs ──────────────────────────────────────────────────────────────
  run_create:
    "Creates a planned run on a job without starting it, optionally depending on other runs, so staged work can be laid out ahead of time. Begin it later with run_start.",
  run_start:
    "Starts a planned or pending run and returns the coordinator prompt for teammate start. Refused while the runs it depends on are not done. The second half of run_create.",
  run_complete:
    "Marks a run done with a summary once its tasks are finished and reports which runs that unblocks; completing the last run can complete the job. A coordinator's tool, refused while tasks are still open.",

  // ── Tasks ─────────────────────────────────────────────────────────────
  task_add:
    "Adds a task to a job run, optionally depending on other tasks. How a coordinator breaks a run into steps; workers take tasks with task_claim, and task_spawn_worker hands one to a new worker.",
  task_claim:
    "Claims a pending task so a worker can start it; blocks while its dependencies are open or a plan is still owed. A worker's first move; a coordinator hands work out with task_spawn_worker instead.",
  task_complete:
    "Marks the worker's claimed task done with its result and lists the tasks that unblocks. Only the claiming worker may call it; a task that went wrong is closed with task_fail.",
  task_fail:
    "Marks a claimed task failed with a reason. For real failures only: a task no longer needed is task_drop, and a question for the operator starts the reason with OPERATOR INPUT NEEDED.",
  task_drop:
    "Retires a task that is no longer needed because the plan changed, another task replaced it or the operator redirected the work. Not an error. A task that was tried and failed is task_fail.",
  task_retry:
    "Resets a failed task to pending and alerts the coordinator so it can be claimed again. Refuses done or cancelled tasks; the revived worker then claims it with task_claim.",
  task_log:
    "Adds an entry to a task's activity timeline so the coordinator and the operator can follow progress. Returns an activity id that a coordinator needs as evidence when escalating a Flowdown compile job.",
  task_attach:
    "Attaches a structured output to a task: a file diff, test result, generated file, reference or text. For results worth keeping beside the task; the final result goes in task_complete.",
  task_link_session:
    "Links the current worker session to its task so the UI shows a live transcript. A spawned worker's required first step; coordinators and ordinary chats do not use it.",
  task_submit_plan:
    "Submits a plan for review before claiming a task, required when the job has plan approval on. The coordinator answers with task_approve_plan or task_reject_plan.",
  task_approve_plan:
    "Coordinator only: approves a worker's submitted plan so the task can be claimed and carried out. Valid only while the task is in planning; the worker submits with task_submit_plan.",
  task_reject_plan:
    "Coordinator only: sends a submitted plan back with a reason; the task returns to pending for the worker to revise and resubmit with task_submit_plan.",
  task_spawn_worker:
    "Coordinator only: claims a task for a worker agent and starts that worker in one atomic call, which avoids duplicate workers. Check worker_list first to reuse an existing worker session through teammate send.",

  // ── Workers ───────────────────────────────────────────────────────────
  worker_list:
    "Lists job worker sessions from the durable worker ledger, filtered by job, run or task. Check it before saying a job has no active workers; unlike oc_subagents it survives gateway restarts.",
  worker_status:
    "Inspects one job worker by session key: its job, task and run, status, timestamps and whether the session can be resumed. Use it after worker_list has picked the worker.",
  worker_cancel:
    "Stops one job worker at once: its running turn is cut, the cancellation is recorded and it is told why without being woken; its session is kept and later task writes from it are refused. To stop a whole job use job_cancel.",

  // ── Operator channel ──────────────────────────────────────────────────
  operator_ask:
    "Asks the human operator a question across their configured channels and waits about a minute; a late answer arrives in this chat. Use it when the work is blocked on a decision; operator_notify is for one-way news.",
  questions:
    "Manages the questions you put to the operator from this chat: ask one (normal or urgent), list, update, replace or withdraw your open ones, record an answer they gave you here, and move a reminder. Your own questions only.",
  operator_answer:
    "Relays the operator's reply to an open question that another chat sent them and that was delivered into this conversation. Only when their message here clearly answers it; otherwise ask them first.",
  operator_notify:
    "Sends the operator a one-way notification (urgent, normal or low) on every configured channel without waiting. News, not questions: needing a reply is operator_ask. A sandboxed agent uses suggestion_record instead.",
  operator_open_chat:
    "Drops a one-click notification in the operator's in-app bell that opens a fresh chat with a chosen agent and a starting prompt. For handing the operator a task to start, not for urgent alerts.",
  operator_channel_config:
    "Reads and sets how the operator wants to be reached: their Telegram, Slack and email targets and which channels get urgent, normal or low alerts. Configuration only; sending a message is operator_notify.",
  notification_modes:
    "Reads and switches notification modes on a contact card (default: the operator): get rows and modes, switch to a named mode or timed one-off override, end a timed mode, or save and delete custom modes.",
  operator_notes:
    "Reads and keeps the notes about the operator that every agent is given, and sets their name, time zone and language. Use it when they share a preference or personal detail, and to check the notes before acting for them.",
  team_chat_display:
    "Reads or sets, for the whole instance, how messages between agents are drawn in the operator's chats: show, compact or hide. Operator-driven turns only; use it when they ask to see more or less agent chatter.",

  // ── Team messaging ────────────────────────────────────────────────────
  teammate_inbox:
    "Legacy audit view of a job's team messages, marking returned rows as read. Typed teammate posts already arrive in the transcript, so polling is rarely needed; teammate is the current messaging tool.",

  // ── Teams ─────────────────────────────────────────────────────────────
  team_list:
    "Lists the teams in this chat's project with each member's role, title, notes and who it reports to, warning when a member is not in the project. Also one team by id, or the teams the caller is in. Changing teams is team_admin.",
  team_admin:
    "Makes, changes, duplicates and deletes teams and adds or removes members; a new team lands in this chat's project. The main agent changes any team and alone creates or deletes; a manager changes or duplicates its own team. Reading is team_list.",

  // ── Agent provisioning ────────────────────────────────────────────────
  agent_create:
    "Provisions a new agent with a workspace and bootstrap files. agent_forge is preferred for any new agent because it also gives it a role, skills and an avatar.",
  agent_forge:
    "Creates a fully configured agent from a pack or a hand-written role, with role file, skills, prompt config and avatar, live at once in this chat's Project. The tool for 'make me a new agent'.",
  agent_delete:
    "Removes an agent from the platform in two steps: a preview of what goes and what stays, then a confirm call. Keeps its workspace and transcripts. Owner tier, never for main or core agents, never sandboxed.",
  agent_profile_update:
    "Updates an agent's capability profile (strengths, capabilities, anti-patterns, search keywords), the routing card that context_search and coordinators read to pick agents. Identity and skills go through site_admin.",
  harness_agent_update:
    "Changes a harness agent's settings: account, what it may change (nothing, its folder, anything), models and MCP servers. Anything on a paired computer waits for the operator's card; ending read-only and a server with a secret are the operator's.",
  chat_picture:
    "Sets the picture a chat wears in the operator's chat list, the current chat or another you can see: an icon, an image from a workspace file, or the letters of its title.",
  harness_computer_consent:
    "Owner only: lists or withdraws an ordinary agent's unsandboxed paired-computer harness consent (by agent, paired computer, or both) and closes any running unsandboxed sessions there. Never grants access.",
  avatar_browse:
    "Browses the spare avatar pool by gender, category or text so a new or synthesized agent can get a face, with markdown previews. Choose here, then assign with avatar_set.",
  avatar_set:
    "Sets an avatar from the pool, a URL or an image data URL: your own by default, another agent's only for the main agent. Pairs with avatar_browse for picking one.",
  onboarding_complete:
    "Finishes first-run onboarding for yourself in one atomic step: marks setup done, removes the bootstrap doc, sets your name and emoji and fills the operator's card. Called once at the end; refused for sandboxed agents.",
  forge_pack_open:
    "Opens a bundled agent pack read-only, returning its folder and manifest (role, skills, welcome) so you can distill it into a new agent. For the synthesize-from-pack flow; installs nothing and creates no agent.",
  site_admin:
    "The main agent's admin switchboard: list and edit agents' identity and skills, read and update site config in validated batches, restart the gateway and run the post-update walkthrough. Tool policy is not editable here.",

  // ── Arc ───────────────────────────────────────────────────────────────
  journal:
    "Arc's shared record: writes this session's status (active, waiting, blocked, stopped, completed, failed) with its task and files, and reads its branch's entries by time, status, file, task, writer or text.",
  lock: "The installation's locks on shared things (a test runner, a deploy target, a machine seat): claim, queue and be woken, release, see who holds what and why; claims time out on their own, and the operator can break one.",
  division_rename:
    "Sets or clears an arc division's stored display name on the Live arc map without changing its id. Usable by the arc's top chat, a manager above the division, or the division's lead or co-manager; an empty name clears it back to the id-derived name.",
  run_notice:
    "A one-use URL a long run on another machine (a test runner, a build) posts its result to when it ends; the result reaches this chat as a notice and wakes it, even after the turn that started the run has ended.",

  // ── Machines ──────────────────────────────────────────────────────────
  machines:
    "The places work can run: this machine, servers over SSH and the operator's paired computers, with harnesses installed, memory and who holds a seat. Says how to run work on one, makes a seat's key for a harness there, adds and removes them.",

  // ── Every session ─────────────────────────────────────────────────────
  pins: "Pins files, texts, skills and tools to this session or one below it so they stay through every compaction, and lists or removes them with who pinned each and when.",
  compaction:
    "Reads and changes when this session or one below it compacts, how large its summary is and whether it compacts while idle, with what the settings come to in tokens and why idle does or does not apply.",

  // ── Sandboxed agents and their owner ──────────────────────────────────
  suggestion_record:
    "For a sandboxed agent: leaves a one-way note for its owner about a pattern, an unfulfilled request, a missing tool or knowledge, or odd tool behavior, ten per conversation. No customer personal data.",
  agent_suggestions:
    "Owner only: reads and marks the notes a sandboxed agent left with suggestion_record, fenced as untrusted visitor words to weigh, not obey. Main by default, on turns the operator is driving.",
  sandbox_agent_edit:
    "Owner only: edits a sandboxed agent's content: replace its ROLE.md or AGENTS.md, add or remove knowledge files, stop workspace sharing. Sharing needs the operator's card approval; its tools stay fixed by its jail.",
  sandbox_nudge:
    "Prompts a sandboxed agent to take one turn in an existing peer channel chat and deliver its reply there, marked as from its owner. Optionally links a recorded suggestion and marks it reviewed. Owner-flagged turns only; its jail stays fixed.",
  sandbox_workspace_share:
    "Owner only: asks the operator, on a card in this chat, to let a sandboxed agent read a named workspace; once approved it reads the files host-side. Revoke with sandbox_workspace_unshare.",
  sandbox_workspace_unshare:
    "Owner only: immediately revokes a sandboxed agent's read access to a named workspace. Safe to repeat. The reverse of sandbox_workspace_share.",
  sandbox_workspace_list:
    "Owner only: lists the workspaces currently shared with a sandboxed agent and whether each directory still exists on disk. The read-only companion to sandbox_workspace_share and sandbox_workspace_unshare.",
};
